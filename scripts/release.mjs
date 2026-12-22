#!/usr/bin/env node
/**
 * Number One Bridge (n1-bridge) — Deterministic Release Preparation Utility
 *
 * Automates version bumps, lockfile & fallback version synchronization, and
 * CHANGELOG.md `[Unreleased]` promotion so every release is ready for
 * zero-secret GitHub Actions OIDC Trusted Publishing to npm.
 *
 * Usage:
 *   node scripts/release.mjs <patch|minor|major|X.Y.Z> [--apply] [--date YYYY-MM-DD] [--root <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditMetadataAndReleaseParity } from './preflight.mjs';

const STRICT_SEMVER_RX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
const ISO_DATE_RX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parse a strict SemVer 2.0.0 string (no leading `v`, no build metadata).
 */
export function parseSemver(version) {
  if (typeof version !== 'string') {
    throw new Error(`Invalid semver value: ${String(version)}`);
  }
  const trimmed = version.trim();
  const match = STRICT_SEMVER_RX.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid semver string: "${version}"`);
  }
  const prerelease = match[4] ?? null;
  if (prerelease !== null) {
    const ids = prerelease.split('.');
    for (const id of ids) {
      if (!id || (/^\d+$/.test(id) && id.length > 1 && id.startsWith('0'))) {
        throw new Error(`Invalid semver prerelease identifier in "${version}"`);
      }
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    raw: trimmed
  };
}

/**
 * Compute the next target version from `currentVersion` and a bump keyword
 * (`patch`, `minor`, `major`) or an explicit SemVer string.
 */
export function computeNextVersion(currentVersion, bumpOrVersion) {
  const cur = parseSemver(currentVersion);
  if (typeof bumpOrVersion !== 'string' || !bumpOrVersion.trim()) {
    throw new Error('Release target is required (patch | minor | major | X.Y.Z)');
  }
  const target = bumpOrVersion.trim();
  let next;
  if (target === 'patch') {
    next = `${cur.major}.${cur.minor}.${cur.patch + 1}`;
  } else if (target === 'minor') {
    next = `${cur.major}.${cur.minor + 1}.0`;
  } else if (target === 'major') {
    next = `${cur.major + 1}.0.0`;
  } else {
    const parsed = parseSemver(target.startsWith('v') ? target.slice(1) : target);
    next = parsed.raw;
  }

  if (next === cur.raw) {
    throw new Error(`Target version ${next} matches current package.json version ${cur.raw}`);
  }
  return next;
}

/**
 * Promote `## [Unreleased]` content in `CHANGELOG.md` into `## [<version>] - <date>`,
 * preserving an empty `## [Unreleased]` section above it.
 */
export function promoteChangelog(changelogContent, nextVersion, releaseDate) {
  parseSemver(nextVersion);
  if (!ISO_DATE_RX.test(releaseDate)) {
    throw new Error(`Invalid release date "${releaseDate}" (expected YYYY-MM-DD)`);
  }

  const normalized = changelogContent.replace(/\r\n/g, '\n');
  const eol = changelogContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = normalized.split('\n');

  const versionPrefix = `## [${nextVersion}]`;
  if (lines.some((line) => line.trimStart().startsWith(versionPrefix))) {
    throw new Error(`CHANGELOG.md already contains a section for ${versionPrefix}`);
  }

  const unreleasedIdx = lines.findIndex((line) => line.trim() === '## [Unreleased]');
  if (unreleasedIdx === -1) {
    throw new Error('CHANGELOG.md is missing a `## [Unreleased]` heading');
  }

  let nextHeadingIdx = lines.length;
  for (let i = unreleasedIdx + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## [')) {
      nextHeadingIdx = i;
      break;
    }
  }

  const unreleasedBody = lines.slice(unreleasedIdx + 1, nextHeadingIdx);
  const hasReleaseNotes = unreleasedBody.some((line) => line.trim().length > 0);
  if (!hasReleaseNotes) {
    throw new Error('CHANGELOG.md `## [Unreleased]` section is empty; document release notes before cutting a release');
  }

  let bodyStart = 0;
  while (bodyStart < unreleasedBody.length && unreleasedBody[bodyStart].trim() === '') {
    bodyStart++;
  }
  let bodyEnd = unreleasedBody.length;
  while (bodyEnd > bodyStart && unreleasedBody[bodyEnd - 1].trim() === '') {
    bodyEnd--;
  }
  const trimmedBody = unreleasedBody.slice(bodyStart, bodyEnd);

  const before = lines.slice(0, unreleasedIdx + 1);
  const after = lines.slice(nextHeadingIdx);
  const promoted = [
    ...before,
    '',
    `## [${nextVersion}] - ${releaseDate}`,
    '',
    ...trimmedBody,
    '',
    ...after
  ];

  return promoted.join(eol);
}

function readAndOptionallyRewriteFile(filePath, apply, computeNext) {
  const fd = fs.openSync(filePath, apply ? fs.constants.O_RDWR : fs.constants.O_RDONLY);
  try {
    const raw = fs.readFileSync(fd, 'utf8');
    const next = computeNext(raw);
    if (apply && typeof next === 'string' && next !== raw) {
      const buf = Buffer.from(next, 'utf8');
      fs.ftruncateSync(fd, 0);
      let offset = 0;
      while (offset < buf.length) {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
        if (written <= 0) break;
        offset += written;
      }
      return true;
    }
    return typeof next === 'string' && next !== raw;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Prepare a repository release deterministically. Defaults to dry-run (`apply: false`).
 */
export function prepareRelease(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const apply = Boolean(options.apply);
  const releaseDate = options.date ?? new Date().toISOString().slice(0, 10);

  if (!ISO_DATE_RX.test(releaseDate)) {
    throw new Error(`Invalid --date "${releaseDate}" (expected YYYY-MM-DD)`);
  }

  const pkgPath = path.join(rootDir, 'package.json');
  const pkgRaw = fs.readFileSync(pkgPath, 'utf8');
  const pkg = JSON.parse(pkgRaw);
  const packageName = String(pkg.name ?? '');
  const currentVersion = String(pkg.version ?? '');
  const nextVersion = computeNextVersion(currentVersion, options.bump);
  const releaseTag = `v${nextVersion}`;
  const isPrerelease = nextVersion.includes('-');
  const npmTag = isPrerelease ? 'next' : 'latest';

  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  const changelogRaw = fs.readFileSync(changelogPath, 'utf8');
  const nextChangelog = promoteChangelog(changelogRaw, nextVersion, releaseDate);

  const modifiedFiles = [];

  const pkgChanged = readAndOptionallyRewriteFile(pkgPath, apply, (raw) => {
    const parsed = JSON.parse(raw);
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    parsed.version = nextVersion;
    return JSON.stringify(parsed, null, 2).replace(/\n/g, eol) + eol;
  });
  if (pkgChanged) modifiedFiles.push('package.json');

  const changelogChanged = readAndOptionallyRewriteFile(changelogPath, apply, () => nextChangelog);
  if (changelogChanged) modifiedFiles.push('CHANGELOG.md');

  let parity = { errors: [], warnings: [], remediated: [] };
  if (apply) {
    parity = auditMetadataAndReleaseParity(rootDir, { fix: true });
    if (parity.errors.length > 0) {
      const summary = parity.errors.map((e) => `${e.file}: ${e.message}`).join('; ');
      throw new Error(`Post-bump release parity check failed: ${summary}`);
    }
  }

  return {
    applied: apply,
    packageName,
    previousVersion: currentVersion,
    version: nextVersion,
    releaseTag,
    npmTag,
    isPrerelease,
    releaseDate,
    modifiedFiles,
    remediated: parity.remediated,
    nextCommands: [
      `git tag -a ${releaseTag} -m "Release ${releaseTag}"`,
      `git push origin ${releaseTag}`
    ]
  };
}

function parseCliArgs(argv) {
  const opts = {
    bump: null,
    apply: false,
    date: null,
    rootDir: process.cwd(),
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--dry-run') {
      opts.apply = false;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--date' && i + 1 < argv.length) {
      opts.date = argv[++i];
    } else if (arg === '--root' && i + 1 < argv.length) {
      opts.rootDir = argv[++i];
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: node scripts/release.mjs <patch|minor|major|X.Y.Z> [--apply] [--dry-run] [--date YYYY-MM-DD] [--root <dir>] [--json]'
      );
      process.exit(0);
    } else if (!arg.startsWith('-') && !opts.bump) {
      opts.bump = arg;
    } else {
      throw new Error(`Unknown or unexpected argument: ${arg}`);
    }
  }
  if (!opts.bump) {
    throw new Error('Missing release target (patch | minor | major | X.Y.Z)');
  }
  return opts;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    const report = prepareRelease({
      rootDir: cliOpts.rootDir,
      bump: cliOpts.bump,
      apply: cliOpts.apply,
      date: cliOpts.date ?? undefined
    });
    if (cliOpts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const mode = report.applied ? 'APPLIED' : 'DRY-RUN';
      console.log(
        `[release:${mode}] ${report.packageName}: ${report.previousVersion} -> ${report.version} (tag=${report.releaseTag}, npm_tag=${report.npmTag})`
      );
      if (report.remediated.length > 0) {
        for (const item of report.remediated) {
          console.log(`  - ${item}`);
        }
      }
      console.log('Next CI publish commands (after PR merge to master):');
      for (const cmd of report.nextCommands) {
        console.log(`  ${cmd}`);
      }
    }
  } catch (err) {
    console.error(`[release:error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
