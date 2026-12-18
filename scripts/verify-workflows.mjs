#!/usr/bin/env node
/**
 * Number One Bridge — GitHub Actions, Container & Supply-Chain Integrity Verifier
 *
 * Deterministically validates every workflow under `.github/workflows/`,
 * `.github/dependabot.yml`, and `Dockerfile`:
 *   1. Explicit least-privilege `permissions:` block (forbids `write-all` and `read-all`).
 *   2. Explicit `timeout-minutes:` on every job.
 *   3. Immutable 40-character hexadecimal commit SHA pinning on all `uses:`.
 *   4. `persist-credentials: false` on every `actions/checkout` step.
 *   5. `pull_request_target` safety (forbids checking out untrusted PR head refs
 *      and flags spoofable `github.actor == 'dependabot[bot]'` conditions).
 *   6. Unsafe untrusted-context script injection guard in `run:` blocks.
 *   7. Lockstep SHA & version-comment pinning for multi-subaction repos
 *      (e.g., `github/codeql-action/{init,autobuild,analyze,upload-sarif}`).
 *   8. `.github/dependabot.yml` schema, `github-actions` ecosystem, `cooldown:`
 *      supply-chain defense, and `github/codeql-action*` group guard.
 *   9. `Dockerfile` immutable `@sha256:` base-image digest pinning.
 *  10. Optional `--verify-remote-tags`: resolves `# vX.Y.Z` tag comments via `gh api`
 *      and verifies each pinned 40-char SHA matches the upstream Git tag.
 *
 * Usage:
 *   node scripts/verify-workflows.mjs [--root <dir>] [--files a,b] [--verify-remote-tags] [--skip-dockerfile] [--json]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA40_RX = /^[0-9a-f]{40}$/i;
const USES_RX =
  /\buses\s*:\s*['"]?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)@([^\s'"]+)['"]?(?:\s*#\s*([^\r\n]+))?/;
const TAG_COMMENT_RX = /^(v?\d+(?:\.\d+){0,2}(?:[-+][A-Za-z0-9._-]+)?)\b/;
export const EXACT_SEMVER_TAG_RX = /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;

const UNSAFE_RUN_EXPR_RX =
  /\$\{\{\s*github\.event\.(?:issue\.(?:title|body)|pull_request\.(?:title|body|head\.(?:ref|label))|comment\.body|review\.body|review_comment\.body|discussion\.(?:title|body)|head_commit\.message|commits\[[^\]]*\]\.message)\b/;

/**
 * Parse every third-party GitHub Action `uses:` reference in a workflow file.
 */
export function extractActionUses(content, filePath = '') {
  const uses = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = USES_RX.exec(trimmed);
    if (!match) continue;
    const fullAction = match[1];
    const ref = match[2];
    const rawComment = (match[3] ?? '').trim();
    const tagMatch = TAG_COMMENT_RX.exec(rawComment);
    const parts = fullAction.split('/');
    const repo = `${parts[0]}/${parts[1]}`;
    const subpath = parts.length > 2 ? parts.slice(2).join('/') : '';
    uses.push({
      file: filePath,
      line: i + 1,
      action: fullAction,
      repo,
      subpath,
      ref,
      isPinnedSha: SHA40_RX.test(ref),
      tagComment: tagMatch ? tagMatch[1] : null,
      rawComment
    });
  }
  return uses;
}

const SAFE_GITHUB_REPO_RX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_GIT_TAG_RX = /^[A-Za-z0-9._+-]+$/;

function resolveViaGhApi(repo, tag, ghExec) {
  const raw = JSON.parse(ghExec(['api', `repos/${repo}/git/ref/tags/${tag}`]));
  const refEntry = Array.isArray(raw)
    ? raw.find((item) => item?.ref === `refs/tags/${tag}`)
    : raw;
  let obj = refEntry?.object;
  if (!obj?.sha) {
    throw new Error(`Tag ${tag} not found on ${repo}`);
  }
  for (let depth = 0; depth < 3 && obj.type === 'tag'; depth++) {
    const tagObj = JSON.parse(ghExec(['api', `repos/${repo}/git/tags/${obj.sha}`]));
    if (!tagObj?.object?.sha) {
      throw new Error(`Annotated tag ${tag} on ${repo} could not be dereferenced`);
    }
    obj = tagObj.object;
  }
  if (!SHA40_RX.test(String(obj.sha ?? ''))) {
    throw new Error(`Resolved object for ${repo}@${tag} is not a 40-char SHA`);
  }
  return String(obj.sha).toLowerCase();
}

function resolveViaGitLsRemote(repo, tag, gitExec) {
  if (!SAFE_GITHUB_REPO_RX.test(repo) || !SAFE_GIT_TAG_RX.test(tag)) {
    throw new Error(`Invalid repository or tag identifier: ${repo}@${tag}`);
  }
  const stdout = gitExec([
    'ls-remote',
    '--tags',
    `https://github.com/${repo}.git`,
    `refs/tags/${tag}`,
    `refs/tags/${tag}^{}`
  ]);
  let directSha = null;
  let peeledSha = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const sha = line.slice(0, tabIdx).trim();
    const ref = line.slice(tabIdx + 1).trim();
    if (!SHA40_RX.test(sha)) continue;
    if (ref === `refs/tags/${tag}^{}`) {
      peeledSha = sha.toLowerCase();
    } else if (ref === `refs/tags/${tag}`) {
      directSha = sha.toLowerCase();
    }
  }
  const resolved = peeledSha ?? directSha;
  if (!resolved) {
    throw new Error(`Tag ${tag} not found via git ls-remote on ${repo}`);
  }
  return resolved;
}

/**
 * Resolve an upstream GitHub tag to its underlying commit SHA via `gh api`,
 * falling back to `git ls-remote --tags` when API access to a public upstream
 * tag object is restricted (e.g., repo-scoped GITHUB_TOKEN on Dependabot PRs).
 */
export function resolveRemoteTagCommitSha(
  repo,
  tag,
  ghExec = defaultGhExec,
  gitExec = defaultGitExec
) {
  try {
    return resolveViaGhApi(repo, tag, ghExec);
  } catch (apiErr) {
    if (typeof gitExec !== 'function') {
      throw apiErr;
    }
    try {
      return resolveViaGitLsRemote(repo, tag, gitExec);
    } catch (gitErr) {
      throw new Error(`${apiErr?.message ?? apiErr}; git ls-remote fallback failed: ${gitErr?.message ?? gitErr}`);
    }
  }
}

/**
 * Verify that a 40-char commit SHA exists in an upstream GitHub repository.
 */
export function verifyRemoteCommitExists(repo, sha, ghExec = defaultGhExec) {
  const commitJson = JSON.parse(ghExec(['api', `repos/${repo}/git/commits/${sha}`]));
  return String(commitJson?.sha ?? '').toLowerCase() === sha.toLowerCase();
}

function defaultGhExec(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function defaultGitExec(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  });
}

/**
 * Verify every `actions/checkout` step explicitly declares `persist-credentials: false`.
 */
function auditCheckoutPersistCredentials(relPath, content, errors) {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/\buses\s*:\s*['"]?actions\/checkout@/.test(line)) continue;
    const stepIndentMatch = /^(\s*)-\s/.exec(line) ?? /^(\s*)/.exec(line);
    const stepIndent = stepIndentMatch ? stepIndentMatch[1].length : 0;
    let foundPersistFalse = false;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      const trimmed = next.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = next.length - next.trimStart().length;
      if (indent <= stepIndent && (trimmed.startsWith('- ') || !trimmed.startsWith('with:'))) {
        break;
      }
      if (/^persist-credentials\s*:\s*false\b/.test(trimmed)) {
        foundPersistFalse = true;
        break;
      }
    }
    if (!foundPersistFalse) {
      errors.push({
        file: relPath,
        line: i + 1,
        code: 'checkout-persist-credentials',
        message: 'Step using `actions/checkout` must explicitly set `persist-credentials: false`.'
      });
    }
  }
}

/**
 * Verify every job under `jobs:` defines an explicit `timeout-minutes:`.
 */
function auditJobTimeouts(relPath, content, errors) {
  const lines = content.split(/\r?\n/);
  let inJobs = false;
  let jobsIndent = 0;
  let currentJob = null;

  const finalizeJob = () => {
    if (currentJob && !currentJob.hasTimeout && !currentJob.isReusableCall) {
      errors.push({
        file: relPath,
        line: currentJob.line,
        code: 'missing-job-timeout',
        message: `Job \`${currentJob.name}\` is missing an explicit \`timeout-minutes:\` bound.`
      });
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (!inJobs) {
      if (/^jobs\s*:$/.test(trimmed)) {
        inJobs = true;
        jobsIndent = indent;
      }
      continue;
    }

    if (indent <= jobsIndent) {
      finalizeJob();
      currentJob = null;
      inJobs = false;
      continue;
    }

    if (indent === jobsIndent + 2 && /^[A-Za-z0-9_-]+\s*:$/.test(trimmed)) {
      finalizeJob();
      currentJob = {
        name: trimmed.replace(/:$/, ''),
        line: i + 1,
        hasTimeout: false,
        isReusableCall: false
      };
      continue;
    }

    if (currentJob && indent === jobsIndent + 4) {
      if (/^timeout-minutes\s*:\s*\d+/.test(trimmed)) {
        currentJob.hasTimeout = true;
      } else if (/^uses\s*:/.test(trimmed)) {
        currentJob.isReusableCall = true;
      }
    }
  }
  finalizeJob();
}

/**
 * Detect unsafe direct `${{ github.event.* }}` expression interpolation inside `run:` steps.
 */
function auditRunScriptInjection(relPath, content, errors) {
  const lines = content.split(/\r?\n/);
  let inRunBlock = false;
  let runIndent = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (inRunBlock) {
      if (trimmed && indent <= runIndent) {
        inRunBlock = false;
      } else {
        if (UNSAFE_RUN_EXPR_RX.test(line)) {
          errors.push({
            file: relPath,
            line: i + 1,
            code: 'unsafe-run-interpolation',
            message:
              'Untrusted GitHub event expression interpolated directly inside `run:`; pass via an `env:` variable instead.'
          });
        }
        continue;
      }
    }

    const runMatch = /^(?:-\s+)?run\s*:\s*(.*)$/.exec(trimmed);
    if (runMatch) {
      const rest = runMatch[1].trim();
      if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
        inRunBlock = true;
        runIndent = indent;
      } else if (UNSAFE_RUN_EXPR_RX.test(rest)) {
        errors.push({
          file: relPath,
          line: i + 1,
          code: 'unsafe-run-interpolation',
          message:
            'Untrusted GitHub event expression interpolated directly inside `run:`; pass via an `env:` variable instead.'
        });
      }
    }
  }
}

/**
 * Audit a single workflow file's content.
 */
export function auditWorkflowContent(relPath, content) {
  const errors = [];
  const warnings = [];
  const uses = extractActionUses(content, relPath);

  if (!content.trim()) {
    errors.push({ file: relPath, code: 'empty-workflow', message: 'Workflow file is empty.' });
    return { file: relPath, uses, errors, warnings };
  }

  if (!/^\s*on\s*:/m.test(content)) {
    errors.push({ file: relPath, code: 'missing-trigger', message: 'Missing top-level `on:` trigger.' });
  }
  if (!/^\s*jobs\s*:/m.test(content)) {
    errors.push({ file: relPath, code: 'missing-jobs', message: 'Missing top-level `jobs:` block.' });
  }

  // 1. Explicit least-privilege permissions (zero top-level write scopes)
  if (!/^permissions\s*:/m.test(content)) {
    errors.push({
      file: relPath,
      code: 'missing-permissions',
      message: 'Missing explicit top-level `permissions:` block.'
    });
  } else if (/^\s*permissions\s*:\s*write-all\b/im.test(content)) {
    errors.push({
      file: relPath,
      code: 'write-all-permissions',
      message: 'Workflow declares overly permissive `permissions: write-all`.'
    });
  } else if (/^\s*permissions\s*:\s*read-all\b/im.test(content)) {
    errors.push({
      file: relPath,
      code: 'read-all-permissions',
      message: 'Workflow declares broad `permissions: read-all`; declare explicit minimal scopes instead.'
    });
  } else {
    const permLines = content.split(/\r?\n/);
    let inTopPermissions = false;
    for (let i = 0; i < permLines.length; i++) {
      const line = permLines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = line.length - line.trimStart().length;
      if (!inTopPermissions) {
        if (indent === 0 && /^permissions\s*:/.test(trimmed)) {
          inTopPermissions = true;
        }
        continue;
      }
      if (indent === 0) {
        inTopPermissions = false;
        continue;
      }
      if (/^[a-z0-9_-]+\s*:\s*write\b/i.test(trimmed)) {
        errors.push({
          file: relPath,
          line: i + 1,
          code: 'top-level-write-permissions',
          message: `Top-level \`permissions:\` declares write scope (\`${trimmed}\`). Restrict top-level permissions to \`read\`/\`none\` and scope write permissions to individual jobs.`
        });
      }
    }
  }

  // 1b. Enforce lockfile-pinned `npm ci` instead of unpinned `npm install` in workflow shell commands
  {
    const runLines = content.split(/\r?\n/);
    let inRun = false;
    let runIndent = 0;
    const isUnpinnedNpmInstallLine = (rawLine) => {
      const noSingleQuoted = rawLine.replace(/'[^']*'/g, "''");
      const trimmedCmd = noSingleQuoted.trim();
      if (!trimmedCmd || trimmedCmd.startsWith('#')) return false;
      for (const segment of trimmedCmd.split(/[;&|]+/)) {
        const tokens = segment.trim().split(/\s+/).filter(Boolean);
        if (tokens[0] !== 'npm') continue;
        for (let t = 1; t < tokens.length; t++) {
          const tok = tokens[t];
          if (tok === '--prefix' || tok === '-C' || tok === '--workspace' || tok === '-w') {
            t += 1;
            continue;
          }
          if (tok.startsWith('-')) continue;
          if (tok === 'install' || tok === 'i') return true;
          break;
        }
      }
      return false;
    };
    const checkRunLine = (rawLine, lineNo) => {
      if (isUnpinnedNpmInstallLine(rawLine)) {
        errors.push({
          file: relPath,
          line: lineNo,
          code: 'unpinned-npm-install',
          message:
            'Workflow runs unpinned `npm install` in a `run:` step (flagged by OpenSSF Scorecard Pinned-Dependencies). Use lockfile-pinned `npm ci` instead.'
        });
      }
    };
    for (let i = 0; i < runLines.length; i++) {
      const line = runLines[i];
      const trimmed = line.trim();
      const indent = line.length - line.trimStart().length;
      if (inRun) {
        if (trimmed && indent <= runIndent) {
          inRun = false;
        } else {
          checkRunLine(line, i + 1);
          continue;
        }
      }
      const m = /^(?:-\s+)?run\s*:\s*(.*)$/.exec(trimmed);
      if (m) {
        const rest = m[1].trim();
        if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
          inRun = true;
          runIndent = indent;
        } else {
          checkRunLine(rest, i + 1);
        }
      }
    }
  }

  // 2. Explicit timeout-minutes on every job
  auditJobTimeouts(relPath, content, errors);

  // 3. Immutable 40-char commit SHA pinning
  for (const u of uses) {
    if (!u.isPinnedSha) {
      errors.push({
        file: relPath,
        line: u.line,
        code: 'unpinned-action',
        message: `Action \`${u.action}@${u.ref}\` is not pinned to a 40-character commit SHA.`
      });
    }
  }

  // 4. `actions/checkout` persist-credentials: false
  auditCheckoutPersistCredentials(relPath, content, errors);

  // 5. `pull_request_target` and `workflow_run` untrusted checkout & spoofable bot condition checks
  const hasPullRequestTarget =
    /^\s*pull_request_target\b/m.test(content) ||
    /^\s*on\s*:\s*\[[^\]]*\bpull_request_target\b/m.test(content);
  if (hasPullRequestTarget) {
    const unsafeRefCheckout =
      /\bref\s*:\s*['"]?\$\{\{\s*github\.(?:event\.pull_request\.(?:head\.(?:sha|ref)|merge_commit_sha)|head_ref)\b/.test(
        content
      ) ||
      /\bref\s*:\s*['"]?refs\/pull\/\$\{\{\s*github\.event\.(?:pull_request\.number|number)\s*\}\}\/(?:head|merge)\b/.test(
        content
      );
    if (unsafeRefCheckout) {
      errors.push({
        file: relPath,
        code: 'unsafe-pull-request-target-checkout',
        message:
          'Workflow uses `pull_request_target` and checks out untrusted PR head code, risking secret/token exfiltration.'
      });
    }
    if (/github\.actor\s*==\s*['"]dependabot\[bot\]['"]/.test(content)) {
      errors.push({
        file: relPath,
        code: 'spoofable-bot-condition',
        message:
          'Avoid `github.actor == \'dependabot[bot]\'` under `pull_request_target`; check `github.event.pull_request.user.login` and `head.repo.full_name == github.repository` instead.'
      });
    }
  }

  const hasWorkflowRun =
    /^\s*workflow_run\b/m.test(content) ||
    /^\s*on\s*:\s*\[[^\]]*\bworkflow_run\b/m.test(content);
  if (hasWorkflowRun) {
    const unsafeWorkflowRunCheckout =
      /\bref\s*:\s*['"]?\$\{\{\s*github\.event\.workflow_run\.(?:head_sha|head_branch)\b/.test(content) ||
      /\bref\s*:\s*['"]?\$\{\{\s*github\.event\.pull_request\.(?:head\.(?:sha|ref)|merge_commit_sha)\b/.test(
        content
      ) ||
      /\bref\s*:\s*['"]?refs\/pull\/\$\{\{\s*github\.event\.workflow_run\.pull_requests\[0\]\.number\s*\}\}\/(?:head|merge)\b/.test(
        content
      );
    if (unsafeWorkflowRunCheckout) {
      errors.push({
        file: relPath,
        code: 'unsafe-workflow-run-checkout',
        message:
          'Workflow uses `workflow_run` and checks out untrusted PR head/merge code, risking secret/token exfiltration.'
      });
    }
  }

  // 6. Unsafe expression interpolation inside run:
  auditRunScriptInjection(relPath, content, errors);

  // 7. Multi-subaction lockstep pinning within the workflow
  const byRepoSubpaths = new Map();
  for (const u of uses) {
    if (!u.subpath) continue;
    const list = byRepoSubpaths.get(u.repo) ?? [];
    list.push(u);
    byRepoSubpaths.set(u.repo, list);
  }
  for (const [repo, entries] of byRepoSubpaths.entries()) {
    const uniqueSubpaths = new Set(entries.map((e) => e.subpath));
    if (uniqueSubpaths.size < 2) continue;
    const uniqueShas = new Set(entries.map((e) => e.ref.toLowerCase()));
    if (uniqueShas.size > 1) {
      const details = entries.map((e) => `${e.action}@${e.ref.slice(0, 12)} (line ${e.line})`).join(', ');
      errors.push({
        file: relPath,
        code: 'subaction-version-skew',
        message: `Multi-subaction suite \`${repo}/*\` has mismatched versions in the same workflow: ${details}. All steps must use the exact same commit SHA.`
      });
    }
    const tagComments = new Set(entries.map((e) => e.tagComment).filter(Boolean));
    if (tagComments.size > 1) {
      warnings.push({
        file: relPath,
        code: 'subaction-comment-skew',
        message: `Multi-subaction suite \`${repo}/*\` has inconsistent inline version comments (${Array.from(tagComments).join(', ')}).`
      });
    }
  }

  return { file: relPath, uses, errors, warnings };
}

/**
 * Audit `.github/dependabot.yml` for GitHub Actions monitoring, CodeQL lockstep group,
 * and supply-chain cooldown configuration.
 */
export function auditDependabotConfig(rootDir, allUses) {
  const relPath = '.github/dependabot.yml';
  const absPath = path.join(rootDir, relPath);
  const errors = [];
  const warnings = [];

  if (!fs.existsSync(absPath)) {
    errors.push({
      file: relPath,
      code: 'missing-dependabot-config',
      message: 'Missing `.github/dependabot.yml` supply-chain update configuration.'
    });
    return { file: relPath, errors, warnings };
  }

  const content = fs.readFileSync(absPath, 'utf8');
  if (!/^\s*version\s*:\s*2\b/m.test(content)) {
    errors.push({ file: relPath, code: 'invalid-dependabot-version', message: 'Expected `version: 2`.' });
  }
  if (!/package-ecosystem\s*:\s*['"]?github-actions['"]?/m.test(content)) {
    errors.push({
      file: relPath,
      code: 'missing-github-actions-ecosystem',
      message: 'Dependabot config does not monitor `github-actions`.'
    });
  }
  if (!/^\s*cooldown\s*:/m.test(content)) {
    warnings.push({
      file: relPath,
      code: 'missing-dependabot-cooldown',
      message: 'Consider configuring `cooldown:` periods in `.github/dependabot.yml` to mitigate fresh compromised releases.'
    });
  }

  const codeqlSubpaths = new Set(
    allUses.filter((u) => u.repo === 'github/codeql-action' && u.subpath).map((u) => u.subpath)
  );
  if (codeqlSubpaths.size >= 2) {
    const hasGroupsBlock = /^\s*groups\s*:/m.test(content);
    const hasCodeqlPattern = /github\/codeql-action\*/.test(content);
    if (!hasGroupsBlock || !hasCodeqlPattern) {
      errors.push({
        file: relPath,
        code: 'missing-codeql-dependabot-group',
        message:
          'Workflows use multiple `github/codeql-action/*` steps, so `.github/dependabot.yml` must define a `groups:` pattern matching `github/codeql-action*` to prevent step version skew.'
      });
    }
  }

  return { file: relPath, errors, warnings };
}

/**
 * Verify every `FROM` instruction in `Dockerfile` (excluding `scratch` and internal
 * stage aliases) pins an immutable `@sha256:<64-hex>` digest.
 */
export function auditDockerfileDigestPinning(rootDir) {
  const relPath = 'Dockerfile';
  const absPath = path.join(rootDir, relPath);
  const errors = [];
  let checkedImages = 0;

  if (!fs.existsSync(absPath)) {
    return { checkedImages, errors };
  }

  const content = fs.readFileSync(absPath, 'utf8');
  const stageAliases = new Set(['scratch']);
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const fromMatch = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(trimmed);
    if (!fromMatch) continue;
    const imageRef = fromMatch[1];
    const alias = fromMatch[2];
    if (alias) {
      stageAliases.add(alias.toLowerCase());
    }
    if (stageAliases.has(imageRef.toLowerCase())) continue;
    checkedImages++;
    if (!/@sha256:[0-9a-f]{64}$/i.test(imageRef)) {
      errors.push({
        file: relPath,
        line: i + 1,
        code: 'unpinned-docker-base-image',
        message: `Dockerfile base image \`${imageRef}\` is not pinned to an immutable \`@sha256:\` digest.`
      });
    }
  }

  return { checkedImages, errors };
}

/**
 * Run the full workflow, Dependabot, and container supply-chain integrity audit.
 */
export function verifyRepositoryWorkflows(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const verifyRemoteTags = Boolean(options.verifyRemoteTags);
  const skipDockerfile = Boolean(options.skipDockerfile);
  const filterFiles = Array.isArray(options.files) && options.files.length > 0
    ? new Set(options.files.map((f) => f.replace(/\\/g, '/')))
    : null;
  const ghExec = options.ghExec ?? defaultGhExec;

  const workflowsDir = path.join(rootDir, '.github', 'workflows');
  const errors = [];
  const warnings = [];
  const allUses = [];
  const auditedWorkflows = [];
  const remoteTagChecks = [];

  if (!fs.existsSync(workflowsDir)) {
    errors.push({
      file: '.github/workflows',
      code: 'missing-workflows-dir',
      message: 'No `.github/workflows` directory found.'
    });
  } else {
    const entries = fs
      .readdirSync(workflowsDir)
      .filter((name) => /\.ya?ml$/i.test(name))
      .sort();

    for (const entry of entries) {
      const relPath = `.github/workflows/${entry}`;
      if (filterFiles && !filterFiles.has(relPath)) continue;
      const content = fs.readFileSync(path.join(workflowsDir, entry), 'utf8');
      const result = auditWorkflowContent(relPath, content);
      auditedWorkflows.push(relPath);
      allUses.push(...result.uses);
      errors.push(...result.errors);
      warnings.push(...result.warnings);
    }
  }

  // Cross-workflow lockstep check for multi-subaction suites (e.g. codeql-action across codeql.yml & scorecard.yml)
  const crossRepoUses = filterFiles ? collectAllRepoWorkflowUses(rootDir) : allUses;
  const crossBySubpathRepo = new Map();
  for (const u of crossRepoUses) {
    if (!u.subpath) continue;
    const list = crossBySubpathRepo.get(u.repo) ?? [];
    list.push(u);
    crossBySubpathRepo.set(u.repo, list);
  }
  for (const [repo, entries] of crossBySubpathRepo.entries()) {
    const uniqueShas = new Set(entries.map((e) => e.ref.toLowerCase()));
    const uniqueFiles = new Set(entries.map((e) => e.file));
    if (uniqueShas.size > 1 && uniqueFiles.size > 1) {
      const details = entries.map((e) => `${e.file}:${e.line} (${e.action}@${e.ref.slice(0, 12)})`).join(', ');
      errors.push({
        file: '.github/workflows',
        code: 'cross-workflow-subaction-skew',
        message: `Multi-subaction suite \`${repo}/*\` has mismatched SHAs across workflows: ${details}.`
      });
    }
  }

  // Dependabot audit
  if (!filterFiles || filterFiles.has('.github/dependabot.yml') || auditedWorkflows.length > 0) {
    const depAudit = auditDependabotConfig(rootDir, crossRepoUses);
    errors.push(...depAudit.errors);
    warnings.push(...depAudit.warnings);
  }

  // Dockerfile digest pinning audit
  let dockerBaseImagesChecked = 0;
  if (!skipDockerfile && (!filterFiles || filterFiles.has('Dockerfile'))) {
    const dockerAudit = auditDockerfileDigestPinning(rootDir);
    dockerBaseImagesChecked = dockerAudit.checkedImages;
    errors.push(...dockerAudit.errors);
  }

  // Optional remote GitHub tag-to-SHA provenance verification
  if (verifyRemoteTags) {
    const seenTags = new Map();
    const seenCommits = new Map();
    for (const u of allUses) {
      if (!u.isPinnedSha) continue;
      if (!u.tagComment) {
        warnings.push({
          file: u.file,
          line: u.line,
          code: 'missing-version-comment',
          message: `Pinned action \`${u.action}@${u.ref}\` has no trailing \`# vX.Y.Z\` version comment to verify against upstream tags.`
        });
        continue;
      }
      const pinnedSha = u.ref.toLowerCase();
      if (!EXACT_SEMVER_TAG_RX.test(u.tagComment)) {
        const commitKey = `${u.repo}@${pinnedSha}`;
        let exists = seenCommits.get(commitKey);
        if (exists === undefined) {
          try {
            exists = verifyRemoteCommitExists(u.repo, pinnedSha, ghExec);
          } catch {
            exists = false;
          }
          seenCommits.set(commitKey, exists);
        }
        remoteTagChecks.push({
          repo: u.repo,
          tag: u.tagComment,
          pinnedSha,
          resolvedSha: exists ? pinnedSha : null,
          matched: exists,
          floatingTag: true
        });
        warnings.push({
          file: u.file,
          line: u.line,
          code: 'floating-version-comment',
          message: `Action \`${u.action}\` uses floating comment \`# ${u.tagComment}\`; prefer an exact \`# vX.Y.Z\` tag comment.`
        });
        if (!exists) {
          errors.push({
            file: u.file,
            line: u.line,
            code: 'remote-commit-not-found',
            message: `Pinned commit \`${u.ref}\` does not exist in \`${u.repo}\`.`
          });
        }
        continue;
      }
      const key = `${u.repo}@${u.tagComment}`;
      let resolvedSha = seenTags.get(key);
      if (resolvedSha === undefined) {
        try {
          resolvedSha = resolveRemoteTagCommitSha(u.repo, u.tagComment, ghExec);
          seenTags.set(key, resolvedSha);
        } catch (err) {
          seenTags.set(key, null);
          errors.push({
            file: u.file,
            line: u.line,
            code: 'remote-tag-lookup-failed',
            message: `Failed to resolve upstream tag \`${u.repo}@${u.tagComment}\`: ${err.message}`
          });
          remoteTagChecks.push({
            repo: u.repo,
            tag: u.tagComment,
            pinnedSha,
            resolvedSha: null,
            matched: false
          });
          continue;
        }
      }
      if (resolvedSha === null) continue;
      const matched = resolvedSha === pinnedSha;
      remoteTagChecks.push({
        repo: u.repo,
        tag: u.tagComment,
        pinnedSha,
        resolvedSha,
        matched
      });
      if (!matched) {
        errors.push({
          file: u.file,
          line: u.line,
          code: 'remote-tag-sha-mismatch',
          message: `Action \`${u.action}\` pins SHA \`${u.ref}\` with comment \`# ${u.tagComment}\`, but upstream tag \`${u.repo}@${u.tagComment}\` resolves to \`${resolvedSha}\`.`
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    rootDir,
    auditedWorkflows,
    actionCount: allUses.length,
    dockerBaseImagesChecked,
    remoteTagChecks,
    errors,
    warnings
  };
}

function collectAllRepoWorkflowUses(rootDir) {
  const workflowsDir = path.join(rootDir, '.github', 'workflows');
  if (!fs.existsSync(workflowsDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(workflowsDir).filter((n) => /\.ya?ml$/i.test(n))) {
    const rel = `.github/workflows/${entry}`;
    out.push(...extractActionUses(fs.readFileSync(path.join(workflowsDir, entry), 'utf8'), rel));
  }
  return out;
}

function parseCliArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    files: [],
    verifyRemoteTags: false,
    skipDockerfile: false,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && i + 1 < argv.length) {
      opts.rootDir = argv[++i];
    } else if (arg === '--files' && i + 1 < argv.length) {
      opts.files = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--verify-remote-tags') {
      opts.verifyRemoteTags = true;
    } else if (arg === '--skip-dockerfile') {
      opts.skipDockerfile = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: node scripts/verify-workflows.mjs [--root <dir>] [--files a,b] [--verify-remote-tags] [--skip-dockerfile] [--json]'
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = verifyRepositoryWorkflows(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[verify-workflows] Audited ${report.auditedWorkflows.length} workflow(s), ${report.actionCount} action pin(s), ${report.dockerBaseImagesChecked} Dockerfile base image(s).`
    );
    if (report.remoteTagChecks.length > 0) {
      const ok = report.remoteTagChecks.filter((c) => c.matched).length;
      console.log(`[verify-workflows] Verified ${ok}/${report.remoteTagChecks.length} upstream tag-to-SHA pin(s).`);
    }
    for (const w of report.warnings) {
      console.warn(`[WARN] ${w.file}${w.line ? `:${w.line}` : ''} [${w.code}] ${w.message}`);
    }
    for (const e of report.errors) {
      console.error(`[FAIL] ${e.file}${e.line ? `:${e.line}` : ''} [${e.code}] ${e.message}`);
    }
    if (report.valid) {
      console.log('[verify-workflows] PASS — all workflow and supply-chain integrity checks passed.');
    }
  }
  process.exit(report.valid ? 0 : 1);
}
