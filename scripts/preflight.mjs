#!/usr/bin/env node
/**
 * Number One Bridge — Pre-Push / Pre-PR Preflight Gate & Auto-Remediation Engine
 *
 * Catches CI, CodeQL, OpenSSF Scorecard, Supply-Chain, Packaging, and Release failures
 * BEFORE pushing to GitHub, and can deterministically remediate safe lockstep drift (`--fix`).
 *
 * Usage:
 *   node scripts/preflight.mjs [--root <dir>] [--fix] [--full] [--codeql] [--json]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRepositoryWorkflows } from './verify-workflows.mjs';

const POLY_TRAILING_REGEX_RX = new RegExp('\\.replace\\s*\\(\\s*/' + '(?:\\\\/|\\\\s|\\\\.)' + '\\+\\$/');
const HTTP_ERR_EXPOSURE_RX = new RegExp(
  '\\bres\\.(?:end|send|json)\\s*\\([^\\n;]*\\b(?:err|error)\\.' + '(?:stack|message)\\b'
);
const FS_EXISTS_CHECK_RX = new RegExp(
  '\\b(?:fs\\.)?exists' + 'Sync\\s*\\(\\s*([A-Za-z_$][A-Za-z0-9_$.]*)\\s*\\)'
);
const FS_MUTATE_FN_RX = new RegExp(
  '\\b(?:fs\\.)?(?:writeFile|appendFile|chmod|truncate)' + 'Sync\\s*\\(\\s*([A-Za-z_$][A-Za-z0-9_$.]*)'
);

function readFileIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function writeFullFd(fd, content) {
  const buf = Buffer.from(content, 'utf8');
  fs.ftruncateSync(fd, 0);
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
    if (written <= 0) break;
    offset += written;
  }
}

function readAndOptionallyRewriteFile(filePath, fix, computeNext) {
  let fd;
  try {
    fd = fs.openSync(filePath, fix ? fs.constants.O_RDWR : fs.constants.O_RDONLY);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  try {
    const raw = fs.readFileSync(fd, 'utf8');
    const next = computeNext(raw);
    if (fix && typeof next === 'string' && next !== raw) {
      writeFullFd(fd, next);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function stripCommentsAndStringsForScan(code) {
  const noLineComments = code
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) return '';
      return line;
    })
    .join('\n');
  return noLineComments
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function walkSourceFiles(rootDir, relDir, out = []) {
  const absDir = path.join(rootDir, relDir);
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return out;
    }
    throw err;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
    const relPath = path.posix.join(relDir.replace(/\\/g, '/'), entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(rootDir, relPath, out);
    } else if (entry.isFile() && /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(entry.name)) {
      out.push(relPath);
    }
  }
  return out;
}

/**
 * Audit production `src/` and `scripts/` files for CodeQL-class static security issues.
 */
export function auditCodeqlParityPatterns(rootDir) {
  const errors = [];
  const files = [...walkSourceFiles(rootDir, 'src'), ...walkSourceFiles(rootDir, 'scripts')].sort();

  for (const relPath of files) {
    const absPath = path.join(rootDir, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const stripped = stripCommentsAndStringsForScan(raw);
    const lines = stripped.split(/\r?\n/);
    const reportedToctouLines = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (POLY_TRAILING_REGEX_RX.test(line)) {
        errors.push({
          file: relPath,
          line: i + 1,
          code: 'codeql-polynomial-redos',
          message:
            'Polynomial trailing-quantifier regex in `.replace(...)` (CodeQL js/polynomial-redos). Use a linear O(n) char-scanning loop instead.'
        });
      }
      if (HTTP_ERR_EXPOSURE_RX.test(line)) {
        errors.push({
          file: relPath,
          line: i + 1,
          code: 'codeql-http-error-exposure',
          message:
            'HTTP response exposes raw `err.message` or `err.stack` (CodeQL js/stack-trace-exposure). Return a static generic JSON error string.'
        });
      }
      const existsMatch = FS_EXISTS_CHECK_RX.exec(line);
      if (existsMatch) {
        const checkedVar = existsMatch[1];
        const lookaheadEnd = Math.min(lines.length, i + 26);
        for (let j = i; j < lookaheadEnd; j++) {
          if (reportedToctouLines.has(j)) continue;
          const mutateMatch = FS_MUTATE_FN_RX.exec(lines[j]);
          if (mutateMatch && mutateMatch[1] === checkedVar) {
            reportedToctouLines.add(j);
            errors.push({
              file: relPath,
              line: j + 1,
              code: 'codeql-toctou-fs-race',
              message:
                `Potential TOCTOU file system race on \`${checkedVar}\` (CodeQL js/file-system-race): checked for existence then mutated by path.`
            });
          }
        }
      }
    }
  }

  return { scannedFiles: files.length, errors };
}

/**
 * Check package.json, package-lock.json, and CHANGELOG.md version lockstep.
 */
export function auditMetadataAndReleaseParity(rootDir, { fix = false } = {}) {
  const errors = [];
  const warnings = [];
  const remediated = [];

  const pkgRaw = readFileIfExists(path.join(rootDir, 'package.json'));
  if (pkgRaw === null) {
    return { errors, warnings, remediated };
  }
  const pkg = JSON.parse(pkgRaw);
  const pkgVersion = typeof pkg.version === 'string' ? pkg.version.trim() : '';

  if (pkgVersion) {
    readAndOptionallyRewriteFile(path.join(rootDir, 'package-lock.json'), fix, (lockRaw) => {
      const lock = JSON.parse(lockRaw);
      const rootVer = lock.version;
      const pkgVer = lock.packages?.['']?.version;
      if (rootVer !== pkgVersion || pkgVer !== pkgVersion) {
        if (fix) {
          lock.version = pkgVersion;
          if (lock.packages?.['']) {
            lock.packages[''].version = pkgVersion;
          }
          remediated.push(`Synced package-lock.json version (${rootVer ?? 'unset'} -> ${pkgVersion})`);
          return JSON.stringify(lock, null, 2) + '\n';
        }
        errors.push({
          file: 'package-lock.json',
          code: 'lockfile-version-mismatch',
          message: `package-lock.json version mismatch (root=${rootVer}, packages['']=${pkgVer}, package.json=${pkgVersion}). Run \`npm run preflight:fix\`.`
        });
      }
      return null;
    });

    if (Array.isArray(pkg.files) && pkg.files.includes('dist') && !pkg.files.includes('!dist/**/*.map')) {
      errors.push({
        file: 'package.json',
        code: 'missing-map-exclusion',
        message: 'package.json `files` includes `dist` without `!dist/**/*.map` exclusion.'
      });
    }

    const fallbackTargets = [
      {
        rel: 'src/cli.ts',
        rx: /(return\s+parsed\.version\s*\?\?\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(';)/
      },
      {
        rel: 'src/server/http-server.ts',
        rx: /(this\.version\s*=\s*options\.version\s*\?\?\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(';)/
      },
      {
        rel: 'src/sse/sse-hub.ts',
        rx: /(version:\s*meta\.version\s*\?\?\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(')/
      },
      {
        rel: 'src/viewer/cli.ts',
        rx: /(version\?:\s*string\s*\}\)\.version\s*\?\?\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(';[\s\S]{0,80}?return\s+')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(';)/,
        dual: true
      },
      {
        rel: 'src/viewer/sse-client.ts',
        rx: /(platform:\s*'unknown',\s*\r?\n\s*version:\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(')/
      },
      {
        rel: 'src/viewer/web-proxy.ts',
        rx: /(this\.version\s*=\s*options\.version\s*\?\?\s*')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(';)/
      }
    ];

    for (const target of fallbackTargets) {
      readAndOptionallyRewriteFile(path.join(rootDir, target.rel), fix, (raw) => {
        const m = target.rx.exec(raw);
        if (!m) return null;
        const drifted = target.dual ? m[2] !== pkgVersion || m[4] !== pkgVersion : m[2] !== pkgVersion;
        if (!drifted) return null;
        if (fix) {
          remediated.push(`Synced ${target.rel} fallback version to ${pkgVersion}`);
          if (target.dual) {
            return raw.replace(m[0], `${m[1]}${pkgVersion}${m[3]}${pkgVersion}${m[5]}`);
          }
          return raw.replace(m[0], `${m[1]}${pkgVersion}${m[3]}`);
        }
        errors.push({
          file: target.rel,
          code: 'fallback-version-drift',
          message: `${target.rel} fallback version (${m[2]}) does not match package.json (${pkgVersion}). Run \`npm run preflight:fix\`.`
        });
        return null;
      });
    }
  }

  const changelog = pkgVersion ? readFileIfExists(path.join(rootDir, 'CHANGELOG.md')) : null;
  if (changelog !== null && pkgVersion) {
    const expectedPrefix = `## [${pkgVersion}]`;
    const hasSection = changelog
      .split(/\r?\n/)
      .some((line) => line.trimStart().startsWith(expectedPrefix));
    if (!hasSection) {
      errors.push({
        file: 'CHANGELOG.md',
        code: 'missing-changelog-version',
        message: `CHANGELOG.md has no \`## [${pkgVersion}]\` section matching package.json version.`
      });
    }
  }

  return { errors, warnings, remediated };
}

/**
 * Resolve an OS-portable, shell-free npm invocation so `--full` preflight runs identically
 * on Windows (`node <npm-cli.js>`) and POSIX (`npm`) without `shell: true` (CWE-78 safe).
 */
export function resolveNpmInvocation(args = []) {
  const npmExecPath = process.env.npm_execpath;
  if (
    typeof npmExecPath === 'string' &&
    npmExecPath.trim() &&
    /\.(?:c|m)?js$/i.test(npmExecPath) &&
    readFileIfExists(npmExecPath) !== null
  ) {
    return { command: process.execPath, args: [npmExecPath, ...args] };
  }
  if (process.platform === 'win32') {
    const siblingNpmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (readFileIfExists(siblingNpmCli) !== null) {
      return { command: process.execPath, args: [siblingNpmCli, ...args] };
    }
    return { command: 'npm.cmd', args: [...args] };
  }
  return { command: 'npm', args: [...args] };
}

function runCommandStep(label, cmd, args, cwd) {
  const resolved = cmd === 'npm' ? resolveNpmInvocation(args) : { command: cmd, args };
  execFileSync(resolved.command, resolved.args, { cwd, stdio: 'inherit' });
  return label;
}

function runTarballSmokeCheck(rootDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-bridge-preflight-pack-'));
  const smokeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-bridge-preflight-smoke-'));
  try {
    const packCmd = resolveNpmInvocation(['pack', '--pack-destination', packDir]);
    const packOut = execFileSync(packCmd.command, packCmd.args, {
      cwd: rootDir,
      encoding: 'utf8'
    });
    const tgzName = packOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    if (!tgzName) throw new Error('npm pack did not output a tarball filename');
    const tgzPath = path.join(packDir, tgzName);

    const pkgDir = path.join(smokeDir, 'node_modules', ...pkg.name.split('/'));
    fs.mkdirSync(pkgDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', pkgDir], { stdio: 'pipe' });
    const lockPath = path.join(rootDir, 'package-lock.json');
    if (readFileIfExists(lockPath) !== null) {
      fs.copyFileSync(lockPath, path.join(pkgDir, 'package-lock.json'));
      const ciCmd = resolveNpmInvocation(['--prefix', pkgDir, 'ci', '--omit=dev', '--ignore-scripts']);
      execFileSync(ciCmd.command, ciCmd.args, { stdio: 'pipe' });
    }

    const cliScript = path.join(pkgDir, 'dist', 'cli.js');
    const ver = execFileSync(process.execPath, [cliScript, '--version'], { encoding: 'utf8' }).trim();
    if (ver !== pkg.version) {
      throw new Error(`Installed tarball n1-bridge --version returned "${ver}", expected "${pkg.version}"`);
    }

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "const m = await import(process.argv[1]); if (!m.BridgeEngine || !m.BridgeHttpServer) process.exit(1);",
        pkg.name
      ],
      { cwd: smokeDir, stdio: 'pipe' }
    );
  } finally {
    fs.rmSync(packDir, { recursive: true, force: true });
    fs.rmSync(smokeDir, { recursive: true, force: true });
  }
}

export function runPreflightAudit(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const fix = Boolean(options.fix);
  const full = Boolean(options.full);
  const runCodeql = Boolean(options.codeql);

  const errors = [];
  const warnings = [];
  const remediated = [];
  const stepsExecuted = [];

  const metaAudit = auditMetadataAndReleaseParity(rootDir, { fix });
  errors.push(...metaAudit.errors);
  warnings.push(...metaAudit.warnings);
  remediated.push(...metaAudit.remediated);
  stepsExecuted.push('metadata-and-release-parity');

  const codeqlParity = auditCodeqlParityPatterns(rootDir);
  errors.push(...codeqlParity.errors);
  stepsExecuted.push('codeql-parity-static-scan');

  const wfDir = path.join(rootDir, '.github', 'workflows');
  let hasWorkflowsDir = false;
  try {
    fs.readdirSync(wfDir);
    hasWorkflowsDir = true;
  } catch (err) {
    if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'ENOENT') {
      throw err;
    }
  }
  if (hasWorkflowsDir) {
    const wfReport = verifyRepositoryWorkflows({ rootDir });
    errors.push(...wfReport.errors);
    warnings.push(...wfReport.warnings);
    stepsExecuted.push('verify-workflows');
  }

  if (full && errors.length === 0) {
    try {
      stepsExecuted.push(runCommandStep('typecheck', 'npm', ['run', 'typecheck'], rootDir));
      stepsExecuted.push(runCommandStep('build', 'npm', ['run', 'build'], rootDir));
      stepsExecuted.push(runCommandStep('test', 'npm', ['test'], rootDir));
      stepsExecuted.push(runCommandStep('npm-audit', 'npm', ['audit', '--audit-level=high'], rootDir));
      runTarballSmokeCheck(rootDir);
      stepsExecuted.push('tarball-smoke-test');
    } catch (err) {
      errors.push({
        file: 'package.json',
        code: 'full-preflight-failed',
        message: `Full preflight step failed: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }

  if (runCodeql && errors.length === 0) {
    let hasCodeql = false;
    try {
      execFileSync('codeql', ['--version'], { stdio: 'ignore' });
      hasCodeql = true;
    } catch {
      warnings.push({
        file: '.github/workflows/codeql.yml',
        code: 'codeql-cli-not-installed',
        message: 'Local `codeql` CLI not found on PATH; relying on built-in CodeQL-parity static scan + GitHub CodeQL.'
      });
    }
    if (hasCodeql) {
      const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-bridge-codeql-db-'));
      const sarifOut = path.join(dbDir, 'results.sarif');
      try {
        const dbPath = path.join(dbDir, 'db');
        const createArgs = [
          'database',
          'create',
          dbPath,
          '--language=javascript-typescript',
          `--source-root=${rootDir}`
        ];
        const codeqlConfigPath = path.join(rootDir, '.github', 'codeql', 'codeql-config.yml');
        if (readFileIfExists(codeqlConfigPath) !== null) {
          createArgs.push(`--codescanning-config=${codeqlConfigPath}`);
        }
        execFileSync('codeql', createArgs, { stdio: 'inherit' });
        const ramMb = Math.max(2048, Math.min(8192, Math.floor((os.totalmem() / (1024 * 1024)) * 0.5)));
        execFileSync(
          'codeql',
          [
            'database',
            'analyze',
            dbPath,
            'codeql/javascript-queries:codeql-suites/javascript-security-extended.qls',
            'codeql/javascript-queries:codeql-suites/javascript-security-and-quality.qls',
            `--ram=${ramMb}`,
            '--threads=0',
            '--format=sarif-latest',
            `--output=${sarifOut}`
          ],
          { stdio: 'inherit' }
        );
        const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
        const results = sarif.runs?.flatMap((r) => r.results ?? []) ?? [];
        for (const r of results) {
          const loc = r.locations?.[0]?.physicalLocation;
          errors.push({
            file: loc?.artifactLocation?.uri ?? 'unknown',
            line: loc?.region?.startLine,
            code: `codeql:${r.ruleId ?? 'alert'}`,
            message: r.message?.text ?? 'CodeQL security alert'
          });
        }
        stepsExecuted.push('local-codeql-cli');
      } finally {
        fs.rmSync(dbDir, { recursive: true, force: true });
      }
    }
  }

  return {
    valid: errors.length === 0,
    rootDir,
    scannedSourceFiles: codeqlParity.scannedFiles,
    stepsExecuted,
    remediated,
    errors,
    warnings
  };
}

function parseArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    fix: false,
    full: false,
    codeql: false,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && i + 1 < argv.length) opts.rootDir = argv[++i];
    else if (a === '--fix') opts.fix = true;
    else if (a === '--full') opts.full = true;
    else if (a === '--codeql') opts.codeql = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/preflight.mjs [--root <dir>] [--fix] [--full] [--codeql] [--json]');
      process.exit(0);
    } else {
      process.stderr.write(`Unknown argument: ${String(a).replace(/[\r\n\u2028\u2029]/g, ' ')}\n`);
      process.exit(2);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const report = runPreflightAudit(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[preflight] Scanned ${report.scannedSourceFiles} source file(s); steps: ${report.stepsExecuted.join(', ')}.`
    );
    for (const r of report.remediated) {
      console.log(`[FIXED] ${r}`);
    }
    for (const w of report.warnings) {
      console.warn(`[WARN] ${w.file}${w.line ? `:${w.line}` : ''} [${w.code}] ${w.message}`);
    }
    for (const e of report.errors) {
      const safeLine = `[FAIL] ${e.file}${e.line ? `:${e.line}` : ''} [${e.code}] ${String(e.message).replace(/[\r\n\u2028\u2029]/g, ' ')}`;
      process.stderr.write(`${safeLine}\n`);
    }
    if (report.valid) {
      console.log('[preflight] PASS — ready to push/release.');
    }
  }
  process.exit(report.valid ? 0 : 1);
}
