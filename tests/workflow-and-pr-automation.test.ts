import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const VERIFY_SCRIPT = path.resolve(REPO_ROOT, 'scripts/verify-workflows.mjs');
const PR_AUTOMATION_SCRIPT = path.resolve(REPO_ROOT, 'scripts/pr-automation.mjs');
const tmpDirs: string[] = [];

function createTempDir(prefix = 'n1-bridge-wf-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function runNodeScript(scriptPath: string, args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: unknown; stderr?: unknown };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? '')
    };
  }
}

function evalPolicyPayload(payload: Record<string, unknown>, extraArgs: string[] = []) {
  const dir = createTempDir('n1-bridge-policy-');
  const file = path.join(dir, 'payload.json');
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  const res = runNodeScript(PR_AUTOMATION_SCRIPT, ['evaluate-json', file, ...extraArgs]);
  return { status: res.status, result: JSON.parse(res.stdout) };
}

const VALID_CHECKS = [
  { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'Analyze (javascript-typescript)', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'dependency-review', status: 'COMPLETED', conclusion: 'SUCCESS' }
];

const VALID_COMMITS = [
  {
    oid: 'abcdef1234567890abcdef1234567890abcdef12',
    authorLogin: 'dependabot[bot]',
    authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
    signatureValid: true,
    signatureState: 'VALID'
  }
];

const REPO_PKG = {
  dependencies: { zod: '^4.6.7' },
  devDependencies: { typescript: '^7.0.2', vitest: '^5.1.1' }
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workflow, Dependabot & Container Supply-Chain Verifier (scripts/verify-workflows.mjs)', () => {
  it('passes on the live repository with zero errors across all workflows, dependabot.yml, and Dockerfile', () => {
    const res = runNodeScript(VERIFY_SCRIPT, ['--root', REPO_ROOT, '--json']);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.auditedWorkflows).toContain('.github/workflows/ci.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/codeql.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/dependency-review.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/dependabot-triage.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/workflow-security.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/scorecard.yml');
    expect(report.auditedWorkflows).toContain('.github/workflows/release.yml');
    expect(report.dockerBaseImagesChecked).toBeGreaterThanOrEqual(2);
  });

  it('catches github/codeql-action/* version skew (intra- and cross-workflow) and missing Dependabot group', () => {
    const ws = createTempDir('n1-bridge-skew-');
    writeFile(
      ws,
      '.github/workflows/codeql.yml',
      [
        'name: CodeQL',
        'on: [pull_request]',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  analyze:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: 15',
        '    permissions:',
        '      contents: read',
        '      security-events: write',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
        '        with:',
        '          persist-credentials: false',
        '      - uses: github/codeql-action/init@d2aacf54c2fbc910db8d7ec338fdb54ea48c692d # v3',
        '      - uses: github/codeql-action/analyze@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.5'
      ].join('\n')
    );
    writeFile(
      ws,
      '.github/dependabot.yml',
      [
        'version: 2',
        'updates:',
        '  - package-ecosystem: github-actions',
        '    directory: /',
        '    schedule:',
        '      interval: weekly'
      ].join('\n')
    );

    const res = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report.valid).toBe(false);
    const codes = report.errors.map((e: { code: string }) => e.code);
    expect(codes).toContain('subaction-version-skew');
    expect(codes).toContain('missing-codeql-dependabot-group');
  });

  it('catches unpinned actions, write-all, missing timeout, missing persist-credentials, spoofable bot condition, script injection, and unpinned Dockerfiles', () => {
    const ws = createTempDir('n1-bridge-unsafe-');
    writeFile(
      ws,
      '.github/workflows/bad.yml',
      [
        'name: Unsafe',
        'on:',
        '  pull_request_target:',
        'permissions: write-all',
        'jobs:',
        '  pwn:',
        "    if: github.actor == 'dependabot[bot]'",
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v7',
        '        with:',
        '          ref: ${{ github.event.pull_request.head.sha }}',
        '      - run: echo "${{ github.event.pull_request.title }}"'
      ].join('\n')
    );
    writeFile(ws, 'Dockerfile', 'FROM node:22-alpine\nRUN echo ok\n');
    writeFile(
      ws,
      '.github/dependabot.yml',
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n'
    );

    const res = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    const codes = report.errors.map((e: { code: string }) => e.code);
    expect(codes).toContain('write-all-permissions');
    expect(codes).toContain('missing-job-timeout');
    expect(codes).toContain('unpinned-action');
    expect(codes).toContain('checkout-persist-credentials');
    expect(codes).toContain('unsafe-pull-request-target-checkout');
    expect(codes).toContain('spoofable-bot-condition');
    expect(codes).toContain('unsafe-run-interpolation');
    expect(codes).toContain('unpinned-docker-base-image');
  });
});

describe('Dependabot PR Triage & Merge Policy Engine (scripts/pr-automation.mjs)', () => {
  it('marks github-actions, npm patch/minor, and docker digest updates as READY_TO_MERGE when checks & signatures pass', () => {
    const cases = [
      {
        title: 'build(deps): bump actions/checkout from 4.2.2 to 7.0.1',
        headRefName: 'dependabot/github_actions/actions-checkout-7.0.1',
        files: ['.github/workflows/ci.yml'],
        packageEcosystem: 'github-actions',
        updateType: 'version-update:semver-major'
      },
      {
        title: 'build(deps): bump zod from 4.6.7 to 4.7.0',
        headRefName: 'dependabot/npm_and_yarn/zod-4.7.0',
        files: ['package.json', 'package-lock.json'],
        packageEcosystem: 'npm',
        updateType: 'version-update:semver-minor',
        dependencyType: 'direct:production',
        dependencyNames: ['zod']
      },
      {
        title: 'build(deps): bump node digest from e58326d to 99aa11b',
        headRefName: 'dependabot/docker/node-22.22',
        files: ['Dockerfile'],
        packageEcosystem: 'docker',
        updateType: 'version-update:digest'
      }
    ];

    for (const tc of cases) {
      const { status, result } = evalPolicyPayload({
        pr: {
          number: 42,
          authorLogin: 'dependabot[bot]',
          commits: VALID_COMMITS,
          checks: VALID_CHECKS,
          mergeable: 'MERGEABLE',
          ...tc
        },
        pkgJson: REPO_PKG
      });
      expect(status).toBe(0);
      expect(result.policyEligible).toBe(true);
      expect(result.status).toBe('READY_TO_MERGE');
      expect(result.recommendedLabel).toBe('automerge-eligible');
    }
  });

  it('holds major npm runtime and major Docker base-image bumps for manual review', () => {
    const majorRuntime = evalPolicyPayload({
      pr: {
        number: 52,
        title: 'build(deps): bump zod from 4.6.7 to 5.0.0',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/npm_and_yarn/zod-5.0.0',
        files: ['package.json', 'package-lock.json'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'npm',
        updateType: 'version-update:semver-major',
        dependencyType: 'direct:production',
        dependencyNames: ['zod']
      },
      pkgJson: REPO_PKG
    });
    expect(majorRuntime.status).toBe(0);
    expect(majorRuntime.result.policyEligible).toBe(false);
    expect(majorRuntime.result.status).toBe('HELD_POLICY');
    expect(majorRuntime.result.recommendedLabel).toBe('manual-review-required');

    const majorDocker = evalPolicyPayload({
      pr: {
        number: 53,
        title: 'build(deps): bump node from 22.22 to 24.0',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/docker/node-24',
        files: ['Dockerfile'],
        commits: VALID_COMMITS,
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'docker',
        updateType: 'version-update:semver-major'
      },
      pkgJson: REPO_PKG
    });
    expect(majorDocker.status).toBe(0);
    expect(majorDocker.result.policyEligible).toBe(false);
    expect(majorDocker.result.status).toBe('HELD_POLICY');
  });

  it('hard-blocks PRs with unsigned commits, disallowed files, or tag provenance mismatch', () => {
    const bad = evalPolicyPayload({
      pr: {
        number: 99,
        title: 'build(deps): bump actions/checkout from 7.0.0 to 7.0.1',
        authorLogin: 'dependabot[bot]',
        headRefName: 'dependabot/github_actions/checkout',
        files: ['.github/workflows/ci.yml', 'src/index.ts'],
        commits: [
          {
            oid: '1111111111111111111111111111111111111111',
            authorLogin: 'dependabot[bot]',
            authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
            signatureValid: false,
            signatureState: 'UNSIGNED'
          }
        ],
        remoteTagChecks: [
          {
            repo: 'actions/checkout',
            tag: 'v7.0.1',
            pinnedSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
            resolvedSha: '3d3c42e5aac5ba805825da76410c181273ba90b1',
            matched: false
          }
        ],
        checks: VALID_CHECKS,
        mergeable: 'MERGEABLE',
        packageEcosystem: 'github-actions',
        updateType: 'version-update:semver-patch'
      },
      pkgJson: REPO_PKG
    });
    expect(bad.status).toBe(1);
    expect(bad.result.status).toBe('BLOCKED_INTEGRITY');
    expect(bad.result.securityBlockers.length).toBeGreaterThanOrEqual(3);
  });

  it('hardens dependabot-triage.yml (least-privilege pull_request), codeql.yml (job-scoped perms), ci.yml/release.yml (npm ci + OIDC), preflight.mjs, and standing mandate', async () => {
    const triageWf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/dependabot-triage.yml'), 'utf8');
    expect(triageWf).toContain('pull_request:');
    expect(triageWf).not.toMatch(/^\s*pull_request_target\s*:/m);
    expect(triageWf).not.toMatch(/^\s*workflow_run\s*:/m);
    expect(triageWf).toContain('persist-credentials: false');
    expect(triageWf).toContain('ref: ${{ github.event.pull_request.base.sha }}');
    expect(triageWf).toContain("github.event.pull_request.user.login == 'dependabot[bot]'");
    const triageRunBlocks = triageWf.split(/^\s*run:\s*\|$/m).slice(1);
    for (const block of triageRunBlocks) {
      for (const line of block.split(/\r?\n/)) {
        if (/^\s{0,6}[a-z_-]+:/i.test(line)) break;
        expect(line).not.toContain('${{');
      }
    }

    const releaseWf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
    expect(releaseWf).toContain("tags:\n      - 'v*.*.*'");
    expect(releaseWf).toContain('release:\n    types: [published]');
    expect(releaseWf).toContain('RELEASE_EVENT_TAG: ${{ github.event.release.tag_name }}');
    expect(releaseWf).toContain('check_oidc:');
    expect(releaseWf).toContain('preflight-oidc:');
    expect(releaseWf).toContain('oidc/token/exchange/package/');
    expect(releaseWf).toContain('::add-mask::');
    expect(releaseWf).toContain('--loglevel verbose');
    expect(releaseWf).toContain('find "$(pwd)/release-artifacts"');
    expect(releaseWf).toContain('sha256sum -c SHA256SUMS.txt');
    expect(releaseWf).toContain('const maxAttempts = 60;');
    expect(releaseWf).toContain('const delayMs = 10_000;');
    expect(releaseWf).toContain('Cache-Control');

    const releaseRunBlocks = releaseWf.split(/^\s*run:\s*\|$/m).slice(1);
    for (const block of releaseRunBlocks) {
      for (const line of block.split(/\r?\n/)) {
        if (/^\s{0,6}[a-z_-]+:/i.test(line)) break;
        expect(line).not.toMatch(/\$\{\{\s*inputs\./);
        expect(line).not.toMatch(/\$\{\{\s*github\.event\.release\./);
      }
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      files?: string[];
    };
    expect(pkg.files).toEqual(expect.arrayContaining(['dist', '!dist/**/*.map']));

    // verify-workflows.mjs must reject unsafe workflow_run checkouts, top-level write permissions, and unpinned npm install
    const ws = createTempDir('n1-bridge-wf-hardening-');
    writeFile(
      ws,
      '.github/workflows/bad-hardening.yml',
      [
        'name: Bad Hardening',
        'on:',
        '  workflow_run:',
        '    workflows: [CI]',
        '    types: [completed]',
        'permissions:',
        '  contents: read',
        '  security-events: write',
        'jobs:',
        '  pwn:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
        '        with:',
        '          persist-credentials: false',
        '          ref: ${{ github.event.workflow_run.head_sha }}',
        '      - run: npm --prefix /tmp/smoke install --omit=dev ./pkg.tgz'
      ].join('\n') + '\n'
    );
    writeFile(
      ws,
      '.github/dependabot.yml',
      'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n'
    );
    const badWfRes = runNodeScript(VERIFY_SCRIPT, ['--root', ws, '--json']);
    expect(badWfRes.status).toBe(1);
    const badCodes = JSON.parse(badWfRes.stdout).errors.map((e: { code: string }) => e.code);
    expect(badCodes).toContain('unsafe-workflow-run-checkout');
    expect(badCodes).toContain('top-level-write-permissions');
    expect(badCodes).toContain('unpinned-npm-install');

    // scripts/preflight.mjs must pass on the live repository with zero errors
    const preflightScript = path.resolve(REPO_ROOT, 'scripts/preflight.mjs');
    const preflightRes = runNodeScript(preflightScript, ['--root', REPO_ROOT, '--json']);
    expect(preflightRes.status).toBe(0);
    const preflightReport = JSON.parse(preflightRes.stdout);
    expect(preflightReport.valid).toBe(true);
    expect(preflightReport.errors).toEqual([]);

    // Cross-platform npm invocation resolves cleanly
    const preflightUrl = pathToFileURL(preflightScript).href;
    const preflightMod = (await import(preflightUrl)) as {
      resolveNpmInvocation: (args: string[]) => { command: string; args: string[] };
    };
    const inv = preflightMod.resolveNpmInvocation(['--version']);
    expect(execFileSync(inv.command, inv.args, { encoding: 'utf8' }).trim()).toMatch(/^\d+\.\d+\.\d+/);

    // Standing mandate present across all 4 agent instruction files below <!-- NUMBERONE:END -->
    for (const rel of ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/numberone.mdc', '.github/copilot-instructions.md']) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const endIdx = content.indexOf('<!-- NUMBERONE:END -->');
      const mandateIdx = content.indexOf('## Repository Standing Mandate');
      expect(endIdx).toBeGreaterThan(-1);
      expect(mandateIdx).toBeGreaterThan(endIdx);
      expect(content).toContain('CodeQL');
    }
  });

  it('resolves lightweight tags, annotated tags, prefix-matched tag arrays, and falls back to git ls-remote when gh api fails', async () => {
    const verifyUrl = pathToFileURL(VERIFY_SCRIPT).href;
    const { resolveRemoteTagCommitSha } = (await import(verifyUrl)) as {
      resolveRemoteTagCommitSha: (
        repo: string,
        tag: string,
        ghExec?: (args: string[]) => string,
        gitExec?: (args: string[]) => string
      ) => string;
    };

    const commitSha = 'ed142fd0673e97e23eac54620cfb913e5ce36c25';
    const tagObjSha = 'a9c7b0f06e461e9d4b4d1711f154ee024b8d7ab8';

    // 1. Prefix-matching array response with annotated tag dereference via gh api
    const fromArrayAnnotated = resolveRemoteTagCommitSha(
      'aquasecurity/trivy-action',
      'v0.36.0',
      (args) => {
        if (args[1] === 'repos/aquasecurity/trivy-action/git/ref/tags/v0.36.0') {
          return JSON.stringify([
            { ref: 'refs/tags/v0.36.0-rc1', object: { type: 'commit', sha: '0'.repeat(40) } },
            { ref: 'refs/tags/v0.36.0', object: { type: 'tag', sha: tagObjSha } }
          ]);
        }
        if (args[1] === `repos/aquasecurity/trivy-action/git/tags/${tagObjSha}`) {
          return JSON.stringify({ object: { type: 'commit', sha: commitSha } });
        }
        throw new Error(`unexpected gh api call: ${args.join(' ')}`);
      },
      () => {
        throw new Error('git fallback should not run when gh api succeeds');
      }
    );
    expect(fromArrayAnnotated).toBe(commitSha);

    // 2. Fallback to git ls-remote dereferenced annotated tag (^{}) when gh api throws
    const fromGitFallback = resolveRemoteTagCommitSha(
      'aquasecurity/trivy-action',
      'v0.36.0',
      () => {
        throw new Error('HTTP 403: Resource not accessible by integration');
      },
      (args) => {
        expect(args).toEqual([
          'ls-remote',
          '--tags',
          'https://github.com/aquasecurity/trivy-action.git',
          'refs/tags/v0.36.0',
          'refs/tags/v0.36.0^{}'
        ]);
        return `${tagObjSha}\trefs/tags/v0.36.0\n${commitSha}\trefs/tags/v0.36.0^{}\n`;
      }
    );
    expect(fromGitFallback).toBe(commitSha);

    // 3. Reject invalid repository/tag identifiers in git ls-remote fallback
    expect(() =>
      resolveRemoteTagCommitSha(
        'bad/repo;rm -rf /',
        'v1.0.0',
        () => {
          throw new Error('api failed');
        },
        () => ''
      )
    ).toThrow(/Invalid repository or tag identifier/);
  });

  it('deterministically prepares releases via scripts/release.mjs (dry-run, apply, lockstep sync, and fail-closed validation)', async () => {
    const releaseScript = path.resolve(REPO_ROOT, 'scripts/release.mjs');
    const releaseMod = (await import(pathToFileURL(releaseScript).href)) as {
      parseSemver: (v: string) => { major: number; minor: number; patch: number; prerelease: string | null };
      computeNextVersion: (cur: string, target: string) => string;
      promoteChangelog: (md: string, nextVer: string, date: string) => string;
    };

    expect(releaseMod.parseSemver('0.3.0-rc.1')).toMatchObject({
      major: 0,
      minor: 3,
      patch: 0,
      prerelease: 'rc.1'
    });
    expect(() => releaseMod.parseSemver('0.3.0-01')).toThrow();
    expect(releaseMod.computeNextVersion('0.2.0', 'patch')).toBe('0.2.1');
    expect(releaseMod.computeNextVersion('0.2.0', 'minor')).toBe('0.3.0');
    expect(releaseMod.computeNextVersion('0.2.0', 'major')).toBe('1.0.0');
    expect(() => releaseMod.computeNextVersion('0.2.0', '0.2.0')).toThrow();

    const sampleChangelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### Added',
      '- Automated OIDC npm release pipeline.',
      '',
      '## [0.2.0] - 2026-12-03',
      '',
      '### Added',
      '- Prior release.',
      ''
    ].join('\n');

    const promoted = releaseMod.promoteChangelog(sampleChangelog, '0.3.0', '2026-12-22');
    expect(promoted).toContain('## [Unreleased]\n\n## [0.3.0] - 2026-12-22\n\n### Added\n- Automated OIDC npm release pipeline.');
    expect(() => releaseMod.promoteChangelog(promoted, '0.3.0', '2026-12-22')).toThrow(/already contains/);
    expect(() => releaseMod.promoteChangelog(promoted, '0.4.0', '2026-12-22')).toThrow(/is empty/);

    const ws = createTempDir('n1-bridge-release-prepare-');
    writeFile(
      ws,
      'package.json',
      JSON.stringify(
        {
          name: '@shadow-software-platform/numberone-bridge',
          version: '0.2.0',
          files: ['dist', '!dist/**/*.map']
        },
        null,
        2
      ) + '\n'
    );
    writeFile(
      ws,
      'package-lock.json',
      JSON.stringify(
        {
          name: '@shadow-software-platform/numberone-bridge',
          version: '0.2.0',
          packages: { '': { name: '@shadow-software-platform/numberone-bridge', version: '0.2.0' } }
        },
        null,
        2
      ) + '\n'
    );
    writeFile(ws, 'src/cli.ts', "return parsed.version ?? '0.2.0';\n");
    writeFile(ws, 'src/server/http-server.ts', "this.version = options.version ?? '0.2.0';\n");
    writeFile(ws, 'src/sse/sse-hub.ts', "version: meta.version ?? '0.2.0',\n");
    writeFile(
      ws,
      'src/viewer/cli.ts',
      "return (JSON.parse(raw) as { version?: string }).version ?? '0.2.0';\n} catch {\n  return '0.2.0';\n}\n"
    );
    writeFile(ws, 'src/viewer/sse-client.ts', "platform: 'unknown',\n  version: '0.2.0',\n");
    writeFile(ws, 'src/viewer/web-proxy.ts', "this.version = options.version ?? '0.2.0';\n");
    writeFile(ws, 'CHANGELOG.md', sampleChangelog);

    const dryRun = runNodeScript(releaseScript, ['minor', '--date', '2026-12-22', '--root', ws, '--json']);
    expect(dryRun.status).toBe(0);
    expect(JSON.parse(dryRun.stdout).applied).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).version).toBe('0.2.0');

    const applyRun = runNodeScript(releaseScript, ['minor', '--apply', '--date', '2026-12-22', '--root', ws, '--json']);
    expect(applyRun.status).toBe(0);
    expect(JSON.parse(applyRun.stdout).version).toBe('0.3.0');
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')).version).toBe('0.3.0');
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'package-lock.json'), 'utf8')).version).toBe('0.3.0');
    expect(fs.readFileSync(path.join(ws, 'src/cli.ts'), 'utf8')).toContain("'0.3.0'");
    expect(fs.readFileSync(path.join(ws, 'src/server/http-server.ts'), 'utf8')).toContain("'0.3.0'");
    expect(fs.readFileSync(path.join(ws, 'src/sse/sse-hub.ts'), 'utf8')).toContain("'0.3.0'");
    expect(fs.readFileSync(path.join(ws, 'src/viewer/cli.ts'), 'utf8')).not.toContain("'0.2.0'");
    expect(fs.readFileSync(path.join(ws, 'src/viewer/sse-client.ts'), 'utf8')).toContain("'0.3.0'");
    expect(fs.readFileSync(path.join(ws, 'src/viewer/web-proxy.ts'), 'utf8')).toContain("'0.3.0'");
    expect(fs.readFileSync(path.join(ws, 'CHANGELOG.md'), 'utf8')).toContain('## [0.3.0] - 2026-12-22');
  });
});
