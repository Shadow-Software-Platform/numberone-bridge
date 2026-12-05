#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  AntigravityChatConnector,
  getDefaultAntigravityStateFile
} from './connector/antigravity-connector.js';
import { NumberOneWorkspaceConnector } from './connector/workspace-connector.js';
import { hashPassword, MIN_LOCAL_PASSWORD_LENGTH } from './core/password.js';
import { BridgeEngine } from './engine/bridge-engine.js';
import {
  listSavedBridgeCredentials,
  performCliBridgeLogin,
  removeBridgeCredential,
  resolveSavedBridgeCredential
} from './runtime/cli-credentials.js';
import {
  DEFAULT_BRIDGE_PORT,
  VIEWER_PRODUCT_NAME,
  resolveBridgeServiceConfig,
  stripTrailingSlashes
} from './runtime/config.js';
import { BridgeLogger } from './runtime/logger.js';
import {
  renderAntigravityWatcherSystemdUnit,
  renderCloudFoundryManifest,
  renderOpenRcScript,
  renderSystemdUnit,
  renderWindowsWinswXml
} from './runtime/service-templates.js';
import { BridgeHttpServer } from './server/http-server.js';
import { BridgeStreamSimulator } from './simulator/stream-simulator.js';
import { runBridgeMainViewer } from './viewer/cli.js';
import { launchBrowserOrAppWindow } from './viewer/web-proxy.js';

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  positionals: string[];
  rawTail: string[];
}

const KNOWN_COMMANDS = new Set([
  'setup',
  'serve',
  'login',
  'logout',
  'whoami',
  'connect',
  'connect-antigravity',
  'verify',
  'replay',
  'service',
  'viewer'
]);

const EMAIL_VALIDATION_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  let command = 'serve';
  let commandIndex = -1;
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (commandIndex === -1 && positionals.length === 0 && KNOWN_COMMANDS.has(arg)) {
      command = arg;
      commandIndex = i;
      if (command === 'viewer') {
        return { command, flags, positionals, rawTail: args.slice(i + 1) };
      }
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      flags.version = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  return {
    command,
    flags,
    positionals,
    rawTail: commandIndex >= 0 ? args.slice(commandIndex + 1) : args
  };
}

async function readPackageVersion(): Promise<string> {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const pkgPath = path.resolve(dir, '../package.json');
  const raw = await fsp.readFile(pkgPath, 'utf8');
  const parsed = JSON.parse(raw) as { version?: string };
  return parsed.version ?? '0.2.0';
}

function printHelp(): void {
  console.log(`Number One Bridge (n1-bridge) & ${VIEWER_PRODUCT_NAME}
Event-sourced, non-blocking aggregation bridge & real-time SSE control plane for Number One streams.

Usage:
  n1-bridge setup [options]       First-time setup wizard (Step 1: Admin email, Step 2: Local admin password — zero cloud needed!)
  n1-bridge serve [options]       Start the non-blocking HTTP/HTTPS + SSE service (serves ${VIEWER_PRODUCT_NAME} on :${DEFAULT_BRIDGE_PORT})
  n1-bridge login [options]       Sign in once via browser (Google / Device Key / Local) or key-file and save to ~/.numberone/credentials.json
  n1-bridge whoami [options]      Show saved Bridge credentials and verify live authentication
  n1-bridge logout [options]      Remove saved Bridge credentials (and revoke CLI token by default)
  n1-bridge viewer [options]      Launch ${VIEWER_PRODUCT_NAME} (Linux CLI HUD, Windows desktop/web proxy, or embedded)
  n1-bridge service <action>      Generate service descriptors or probe a running Bridge service
  n1-bridge connect [options]     Watch a local .numberone workspace and ship events to Bridge
  n1-bridge connect-antigravity   Tail local Antigravity transcripts (transcript.jsonl) into Bridge
  n1-bridge verify [options]      Verify cryptographic SHA-256 hash chain of the Bridge journal
  n1-bridge replay [options]      Rebuild CQRS projection snapshot deterministically from journal

Setup options:
  --admin-email <email>           Required Step 1: System Admin email (e.g. onimurasame@gmail.com)
  --admin-password <password>     Step 2: Local Admin password (stored hashed via scrypt; or set in browser on first visit)
  --google-client-id <id>         Optional: Google OAuth Web Client ID (not needed for local login!)
  --google-client-secret <sec>    Optional: Google OAuth Client Secret (enables server-side redirect flow)
  --output <file.json>            Config file output path (default: ./bridge.config.json)
  --port <num>                    Listen port to write into config (default: ${DEFAULT_BRIDGE_PORT})
  --data-dir <dir>                Event journal directory to write into config (default: ./.bridge-data)
  --non-interactive               Fail instead of prompting if required Step 1 admin email is missing

Serve options:
  --host <addr>                   Bind address (default: BRIDGE_HOST, 0.0.0.0 in service/cloud, or 127.0.0.1)
  --port <num>                    Listen port (default: BRIDGE_PORT, PORT, or ${DEFAULT_BRIDGE_PORT})
  --data-dir <dir>                Event journal directory (default: BRIDGE_DATA_DIR or platform default)
  --config <file.json>            Load service configuration from a JSON file (BRIDGE_CONFIG_FILE)
  --service                       Run in OS/cloud service mode (0.0.0.0, JSON logs, OS service data dir)
  --admin-token <token>           Admin bearer token (default: BRIDGE_ADMIN_TOKEN)
  --admin-email <email>           Primary System Admin email (BRIDGE_ADMIN_EMAIL; default: onimurasame@gmail.com)
  --admin-emails <list>           Comma-separated admin emails (BRIDGE_ADMIN_EMAILS; default: onimurasame@gmail.com)
  --admin-password <password>     Bootstrap local admin password (BRIDGE_ADMIN_PASSWORD; hashed via scrypt)
  --admin-password-hash <hash>    Bootstrap pre-hashed scrypt admin password (BRIDGE_ADMIN_PASSWORD_HASH)
  --no-local-auth                 Disable built-in Local Email+Password & Device Security Key login
  --google-client-id <id>         Optional Google OAuth 2.0 Web Client ID (BRIDGE_GOOGLE_CLIENT_ID)
  --google-client-secret <sec>    Optional Google OAuth 2.0 Client Secret (BRIDGE_GOOGLE_CLIENT_SECRET)
  --google-redirect-uri <url>     Optional explicit OAuth callback URL (BRIDGE_GOOGLE_REDIRECT_URI)
  --google-allowed-emails <list>  Optional comma-separated allowlist of non-admin emails
  --google-allowed-domains <list> Optional comma-separated allowlist of email/Workspace domains
  --google-allow-any-email        Allow any verified Google account to sign in as a standard RBAC user
  --dev-auth                      Enable X-Bridge-Principal header switching (dev/demo only)
  --demo                          Seed multi-tenant demo topology, enable dev auth & live stream simulator
  --api-only                      Disable built-in ${VIEWER_PRODUCT_NAME} web view (for external UI hosting)
  --viewer-dir <dir>              Override static viewer asset directory (default: built-in ui/)
  --base-path <prefix>            Mount service & viewer under a reverse-proxy prefix (e.g. /bridge)
  --trust-proxy                   Honor X-Forwarded-Host / X-Forwarded-Proto headers
  --cors-origin <origin>          Set Access-Control-Allow-Origin header
  --tls-cert <file>               Enable native HTTPS with PEM certificate (BRIDGE_TLS_CERT)
  --tls-key <file>                Enable native HTTPS with PEM private key (BRIDGE_TLS_KEY)
  --tls-ca <file>                 Optional CA bundle for client cert verification (BRIDGE_TLS_CA)
  --log-format <text|json>        Log format (default: json in service/cloud, text interactively)
  --log-file <path>               Optional async append log file path (BRIDGE_LOG_FILE)
  --pid-file <path>               Optional PID file path for Linux/Unix supervisors (BRIDGE_PID_FILE)
  --drain-ms <ms>                 Graceful readiness drain delay before closing sockets (BRIDGE_SHUTDOWN_DRAIN_MS)
  --metrics-public                Expose /api/v1/metrics without Bearer auth (for internal Prometheus scrapers)

Service actions:
  n1-bridge service status [--url http://127.0.0.1:${DEFAULT_BRIDGE_PORT}]
  n1-bridge service print-systemd [--port ${DEFAULT_BRIDGE_PORT}] [--data-dir /var/lib/numberone-bridge]
  n1-bridge service print-openrc  [--port ${DEFAULT_BRIDGE_PORT}] [--data-dir /var/lib/numberone-bridge]
  n1-bridge service print-winsw   [--port ${DEFAULT_BRIDGE_PORT}] [--data-dir "C:\\ProgramData\\NumberOneBridge\\data"]
  n1-bridge service print-cf      [--port ${DEFAULT_BRIDGE_PORT}] [--app-name numberone-bridge]
  n1-bridge service print-antigravity-systemd [--env-file %h/.config/numberone-bridge/tenant.env]

Connect options:
  --workspace <dir>               Path to a workspace containing .numberone/ (default: .)
  --bridge-url <url>              Target Bridge server URL (default: http://127.0.0.1:${DEFAULT_BRIDGE_PORT})
  --repo-id <id>                  Target registered Bridge repository ID (required; connect-antigravity also reads REPO_ANTIGRAVITY_CHATS_ID)
  --token <token>                 Bearer API token for ingestion
  --principal <id>                Dev principal header (if Bridge runs with --dev-auth)
  --brain-dir <dirs>              Antigravity brain root(s), comma- or path-delimiter-separated (connect-antigravity)
  --state-file <file>             Persistent byte-offset checkpoint JSON path (connect-antigravity)
  --poll-ms <ms>                  Transcript scan interval in ms (default: 2500, connect-antigravity)
  --from-end                      Only ship new turns appended after startup (connect-antigravity)
  --once                          Sync once and exit instead of watching continuously

Global options:
  -v, --version                   Print version
  -h, --help                      Show this help message`);
}

function stringFlag(flags: Record<string, string | boolean>, key: string, fallback?: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string' && v.length > 0) return v;
  return fallback;
}

function boolFlag(flags: Record<string, string | boolean>, key: string, envKey?: string): boolean {
  if (flags[key] === true || flags[key] === 'true') return true;
  if (flags[key] === 'false') return false;
  if (envKey && process.env[envKey] === 'true') return true;
  return false;
}

async function handleServiceCommand(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const action = positionals[0] ?? 'status';
  const portRaw = stringFlag(flags, 'port');
  const port = portRaw ? Number.parseInt(portRaw, 10) : DEFAULT_BRIDGE_PORT;
  const templateOpts = {
    serviceName: stringFlag(flags, 'service-name'),
    port: Number.isFinite(port) ? port : DEFAULT_BRIDGE_PORT,
    host: stringFlag(flags, 'host'),
    dataDir: stringFlag(flags, 'data-dir'),
    nodeBin: stringFlag(flags, 'node-bin'),
    cliScript: stringFlag(flags, 'cli-script'),
    user: stringFlag(flags, 'user'),
    group: stringFlag(flags, 'group'),
    envFile: stringFlag(flags, 'env-file'),
    workingDir: stringFlag(flags, 'working-dir'),
    appName: stringFlag(flags, 'app-name')
  };

  if (action === 'print-systemd') {
    process.stdout.write(renderSystemdUnit(templateOpts));
    return;
  }
  if (action === 'print-antigravity-systemd') {
    process.stdout.write(
      renderAntigravityWatcherSystemdUnit({
        serviceName: stringFlag(flags, 'service-name'),
        nodeBin: stringFlag(flags, 'node-bin'),
        cliScript: stringFlag(flags, 'cli-script'),
        envFile: stringFlag(flags, 'env-file'),
        brainDirs: stringFlag(flags, 'brain-dir'),
        stateFile: stringFlag(flags, 'state-file'),
        workingDir: stringFlag(flags, 'working-dir')
      })
    );
    return;
  }
  if (action === 'print-openrc') {
    process.stdout.write(renderOpenRcScript(templateOpts));
    return;
  }
  if (action === 'print-winsw') {
    process.stdout.write(renderWindowsWinswXml(templateOpts));
    return;
  }
  if (action === 'print-cf') {
    process.stdout.write(renderCloudFoundryManifest(templateOpts));
    return;
  }
  if (action === 'status') {
    const baseUrl = stripTrailingSlashes(
      stringFlag(flags, 'url', process.env.BRIDGE_URL ?? `http://127.0.0.1:${templateOpts.port}`)!
    );
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(5000)
      });
      const body = await res.json();
      console.log(JSON.stringify({ reachable: true, httpStatus: res.status, url: baseUrl, health: body }, null, 2));
      if (!res.ok) process.exitCode = 1;
    } catch (err) {
      console.error(
        JSON.stringify(
          {
            reachable: false,
            url: baseUrl,
            error: err instanceof Error ? err.message : String(err)
          },
          null,
          2
        )
      );
      process.exitCode = 1;
    }
    return;
  }

  console.error(
    `Unknown service action "${action}". Expected one of: status, print-systemd, print-antigravity-systemd, print-openrc, print-winsw, print-cf.`
  );
  process.exitCode = 1;
}

async function handleSetupCommand(flags: Record<string, string | boolean>): Promise<void> {
  const nonInteractive = boolFlag(flags, 'non-interactive') || !process.stdin.isTTY;
  const outputPath = path.resolve(
    stringFlag(flags, 'output', stringFlag(flags, 'config', './bridge.config.json'))!
  );
  const host = stringFlag(flags, 'host', process.env.BRIDGE_HOST ?? '127.0.0.1')!;
  const portRaw = stringFlag(flags, 'port', process.env.BRIDGE_PORT);
  const portParsed = portRaw ? Number.parseInt(portRaw, 10) : DEFAULT_BRIDGE_PORT;
  const port = Number.isFinite(portParsed) && portParsed > 0 ? portParsed : DEFAULT_BRIDGE_PORT;
  const dataDir = stringFlag(flags, 'data-dir', process.env.BRIDGE_DATA_DIR ?? './.bridge-data')!;

  let adminEmailRaw =
    stringFlag(flags, 'admin-email') ??
    stringFlag(flags, 'admin-emails') ??
    process.env.BRIDGE_ADMIN_EMAIL ??
    process.env.BRIDGE_ADMIN_EMAILS ??
    '';
  let adminPassword =
    stringFlag(flags, 'admin-password', process.env.BRIDGE_ADMIN_PASSWORD) ?? '';
  let adminPasswordHash =
    stringFlag(flags, 'admin-password-hash', process.env.BRIDGE_ADMIN_PASSWORD_HASH) ?? '';
  const googleClientId =
    stringFlag(flags, 'google-client-id', process.env.BRIDGE_GOOGLE_CLIENT_ID) ?? '';
  const googleClientSecret =
    stringFlag(flags, 'google-client-secret', process.env.BRIDGE_GOOGLE_CLIENT_SECRET) ?? '';

  if (!nonInteractive) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log('Number One Bridge — First-Time Local Setup (No Cloud Account Required)');
      console.log('----------------------------------------------------------------------');
      if (!adminEmailRaw.trim()) {
        while (!adminEmailRaw.trim()) {
          const answer = (
            await rl.question('Step 1 (Required) — Admin email [onimurasame@gmail.com]: ')
          ).trim();
          const candidate = answer || 'onimurasame@gmail.com';
          if (EMAIL_VALIDATION_RE.test(candidate)) {
            adminEmailRaw = candidate;
          } else {
            console.error(`Invalid email address "${candidate}". Please enter a valid email.`);
          }
        }
      }
      if (!adminPassword && !adminPasswordHash) {
        const answer = (
          await rl.question(
            `Step 2 — Local Admin password (min ${MIN_LOCAL_PASSWORD_LENGTH} chars; Enter to set in browser on first visit): `
          )
        ).trim();
        if (answer) {
          if (answer.length < MIN_LOCAL_PASSWORD_LENGTH) {
            console.error(`Step 2 Error: Password must be at least ${MIN_LOCAL_PASSWORD_LENGTH} characters.`);
            process.exitCode = 1;
            return;
          }
          adminPassword = answer;
        }
      }
    } finally {
      rl.close();
    }
  }

  const adminEmails = adminEmailRaw
    .split(/[,;\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  if (adminEmails.length === 0) {
    console.error(
      'Step 1 Error: Admin email is required during setup. Pass --admin-email <email> (or BRIDGE_ADMIN_EMAIL).'
    );
    process.exitCode = 1;
    return;
  }
  for (const email of adminEmails) {
    if (!EMAIL_VALIDATION_RE.test(email)) {
      console.error(`Step 1 Error: Invalid admin email "${email}".`);
      process.exitCode = 1;
      return;
    }
  }

  if (adminPassword && !adminPasswordHash) {
    if (adminPassword.length < MIN_LOCAL_PASSWORD_LENGTH) {
      console.error(
        `Step 2 Error: Admin password must be at least ${MIN_LOCAL_PASSWORD_LENGTH} characters.`
      );
      process.exitCode = 1;
      return;
    }
    adminPasswordHash = await hashPassword(adminPassword);
  }

  const adminToken =
    stringFlag(flags, 'admin-token', process.env.BRIDGE_ADMIN_TOKEN) ??
    `n1b_admin_${randomBytes(24).toString('hex')}`;

  const configPayload: Record<string, unknown> = {
    host,
    port,
    dataDir,
    serveUi: true,
    allowDevHeaderAuth: false,
    adminEmails,
    ...(adminPasswordHash ? { adminPasswordHash } : {}),
    localAuth: {
      enabled: true,
      adminEmails,
      ...(adminPasswordHash ? { adminPasswordHash } : {})
    },
    adminToken
  };

  if (googleClientId.trim()) {
    configPayload.googleOAuth = {
      clientId: googleClientId.trim(),
      ...(googleClientSecret.trim() ? { clientSecret: googleClientSecret.trim() } : {}),
      adminEmails
    };
  }

  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  await fsp.writeFile(outputPath, `${JSON.stringify(configPayload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });

  console.log(`\n[n1-bridge setup] Configuration saved to ${outputPath} (mode 0600).`);
  console.log(`  Step 1 Admin email(s):  ${adminEmails.join(', ')}`);
  console.log(
    `  Step 2 Local Auth:      enabled (${adminPasswordHash ? 'scrypt password hash saved' : 'will prompt to create admin password in browser on first visit'})`
  );
  console.log('  Device Security Keys:   enabled (save a 1-click key on your device after signing in)');
  if (googleClientId.trim()) {
    const mode = googleClientSecret.trim() ? 'oauth_code (redirect + PKCE)' : 'gis (Client ID only)';
    console.log(`  Optional Google OAuth:  enabled (${mode})`);
  }
  console.log(`\nStart Bridge:\n  n1-bridge serve --config "${outputPath}"`);
  console.log(
    `Then open http://${host === '0.0.0.0' ? 'localhost' : host}:${port} to sign in as ${adminEmails[0]} (and save a Device Security Key for 1-click login).`
  );
}

async function main(): Promise<void> {
  const { command, flags, positionals, rawTail } = parseArgs(process.argv);

  if (command === 'viewer') {
    await runBridgeMainViewer(rawTail);
    return;
  }

  if (flags.version) {
    console.log(await readPackageVersion());
    return;
  }

  if (flags.help) {
    printHelp();
    return;
  }

  if (command === 'setup') {
    await handleSetupCommand(flags);
    return;
  }

  if (command === 'service') {
    await handleServiceCommand(positionals, flags);
    return;
  }

  const dataDir = stringFlag(flags, 'data-dir', process.env.BRIDGE_DATA_DIR ?? './.bridge-data')!;

  if (command === 'verify') {
    const engine = new BridgeEngine({ dataDir });
    await engine.start();
    const report = await engine.verifyIntegrity();
    await engine.stop();
    console.log(JSON.stringify(report, null, 2));
    if (!report.valid) process.exitCode = 1;
    return;
  }

  if (command === 'replay') {
    const engine = new BridgeEngine({ dataDir });
    await engine.start();
    const res = await engine.hydrateProjection(true);
    await engine.stop();
    console.log(
      JSON.stringify(
        {
          replayedEvents: res.replayedEvents,
          lastSeq: engine.projection.lastSeq,
          lastHash: engine.projection.lastHash,
          tenants: Object.keys(engine.projection.tenants).length,
          groups: Object.keys(engine.projection.groups).length,
          repos: Object.keys(engine.projection.repos).length
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'login') {
    const profileDir = stringFlag(flags, 'profile-dir');
    const resolved = await resolveSavedBridgeCredential({
      bridgeUrl: stringFlag(flags, 'bridge-url') ?? stringFlag(flags, 'url'),
      profileDir,
      defaultBridgeUrlFallback: `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`
    });
    const noBrowser = boolFlag(flags, 'no-browser');
    const asJson = boolFlag(flags, 'json');
    const timeoutRaw = stringFlag(flags, 'timeout-ms');
    const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined;
    const result = await performCliBridgeLogin({
      bridgeUrl: resolved.bridgeUrl,
      token: stringFlag(flags, 'token'),
      keyFilePath: stringFlag(flags, 'key-file'),
      deviceKey: stringFlag(flags, 'device-key'),
      email: stringFlag(flags, 'email'),
      password: stringFlag(flags, 'password'),
      label: stringFlag(flags, 'label'),
      client: 'n1-bridge-cli',
      setDefault: boolFlag(flags, 'default') || undefined,
      profileDir,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
      onVerificationPrompt: ({ userCode, verificationUrl }) => {
        if (!asJson) {
          console.log(`\nOpen this URL in your browser to approve CLI login (code: ${userCode}):`);
          console.log(`  ${verificationUrl}\n`);
          console.log('Waiting for approval (sign in with Google, 1-Click Device Key, or Local Auth)...');
        }
        if (!noBrowser) {
          try {
            launchBrowserOrAppWindow(verificationUrl, { appWindow: false });
          } catch {
            // Headless / SSH environment — URL already printed above
          }
        }
      }
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `[n1-bridge login] Signed in to ${result.bridgeUrl} as ${result.displayName} (${result.principalId}${result.isSystemAdmin ? ', system_admin' : ''}).`
      );
      console.log(`  Credentials saved to ${result.filePath} (mode 0600, survives all n1 / n1-bridge updates).`);
    }
    return;
  }

  if (command === 'whoami') {
    const profileDir = stringFlag(flags, 'profile-dir');
    const asJson = boolFlag(flags, 'json');
    const listed = await listSavedBridgeCredentials({ profileDir });
    const explicitUrl = stringFlag(flags, 'bridge-url') ?? stringFlag(flags, 'url');
    const resolved = await resolveSavedBridgeCredential({
      bridgeUrl: explicitUrl,
      token: stringFlag(flags, 'token'),
      profileDir
    });
    let liveActor: Record<string, unknown> | null = null;
    let liveError: string | null = null;
    if (resolved.token) {
      try {
        const res = await fetch(`${resolved.bridgeUrl}/api/v1/me`, {
          headers: { Accept: 'application/json', Authorization: `Bearer ${resolved.token}` },
          signal: AbortSignal.timeout(10_000)
        });
        const text = await res.text();
        const data = text ? (JSON.parse(text) as { actor?: Record<string, unknown>; error?: { message?: string } }) : {};
        if (res.ok && data.actor) {
          liveActor = data.actor;
        } else {
          liveError = data.error?.message || `HTTP ${res.status}`;
        }
      } catch (err) {
        liveError = err instanceof Error ? err.message : String(err);
      }
    }
    const payload = {
      credentialsFile: listed.filePath,
      defaultBridgeUrl: listed.defaultBridgeUrl,
      targetBridgeUrl: resolved.bridgeUrl,
      authSource: resolved.source,
      authenticated: Boolean(liveActor),
      actor: liveActor,
      ...(liveError ? { error: liveError } : {}),
      savedBridges: listed.entries
    };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Credentials file: ${listed.filePath}`);
      console.log(`Target Bridge:    ${resolved.bridgeUrl} (source: ${resolved.source})`);
      if (liveActor) {
        console.log(
          `Authenticated as: ${String(liveActor.displayName ?? liveActor.principalId)} (${String(liveActor.principalId)})`
        );
      } else {
        console.log(`Authenticated:    no${liveError ? ` (${liveError})` : ''}`);
      }
    }
    if (!liveActor && resolved.source !== 'none') {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'logout') {
    const profileDir = stringFlag(flags, 'profile-dir');
    const all = boolFlag(flags, 'all');
    const noRevoke = boolFlag(flags, 'no-revoke');
    const asJson = boolFlag(flags, 'json');
    const targetUrl = stringFlag(flags, 'bridge-url') ?? stringFlag(flags, 'url');
    const { removed, filePath } = await removeBridgeCredential(targetUrl, { profileDir, all });
    const revokedTokenIds: string[] = [];
    if (!noRevoke) {
      for (const entry of removed) {
        if (!entry.tokenId || !entry.token) continue;
        try {
          const res = await fetch(
            `${entry.bridgeUrl}/api/v1/tokens/${encodeURIComponent(entry.tokenId)}`,
            {
              method: 'DELETE',
              headers: { Accept: 'application/json', Authorization: `Bearer ${entry.token}` },
              signal: AbortSignal.timeout(10_000)
            }
          );
          if (res.ok) revokedTokenIds.push(entry.tokenId);
        } catch {
          // Best-effort remote revocation; local credentials already removed
        }
      }
    }
    const out = {
      ok: true,
      credentialsFile: filePath,
      removedBridges: removed.map((r) => r.bridgeUrl),
      revokedTokenIds
    };
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else if (removed.length === 0) {
      console.log(`[n1-bridge logout] No saved Bridge credentials matched.`);
    } else {
      console.log(
        `[n1-bridge logout] Removed ${removed.length} saved credential(s) from ${filePath}${revokedTokenIds.length > 0 ? ` (revoked ${revokedTokenIds.length} token(s) on Bridge)` : ''}.`
      );
    }
    return;
  }

  if (command === 'connect') {
    const workspaceDir = stringFlag(flags, 'workspace', '.')!;
    const resolvedCred = await resolveSavedBridgeCredential({
      bridgeUrl: stringFlag(flags, 'bridge-url'),
      token: stringFlag(flags, 'token'),
      profileDir: stringFlag(flags, 'profile-dir'),
      defaultBridgeUrlFallback: `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`
    });
    const bridgeUrl = resolvedCred.bridgeUrl;
    const repoId = stringFlag(flags, 'repo-id', process.env.BRIDGE_REPO_ID);
    const token = resolvedCred.token;
    const principalHeader = stringFlag(flags, 'principal', process.env.BRIDGE_PRINCIPAL);
    const once = boolFlag(flags, 'once');

    if (!repoId) {
      console.error('Error: --repo-id is required for `n1-bridge connect`.');
      process.exitCode = 1;
      return;
    }

    const connector = new NumberOneWorkspaceConnector({
      workspaceDir,
      target: {
        mode: 'http',
        bridgeUrl,
        repoId,
        token,
        principalHeader
      },
      onBatchShipped: (info) => {
        console.log(
          `[n1-bridge connect] shipped ${info.acceptedCount} event(s) (${info.duplicateCount} dup) -> repo=${info.repoId} (seq=${info.lastShippedSeq})`
        );
      },
      onError: (err) => {
        console.error(`[n1-bridge connect] error: ${err.message}`);
      }
    });

    if (once) {
      const outcome = await connector.syncOnce();
      console.log(JSON.stringify(outcome, null, 2));
      return;
    }

    await connector.start();
    console.log(`[n1-bridge connect] watching ${connector.eventsDir} -> ${bridgeUrl} (repo=${repoId})`);

    const shutdown = () => {
      connector.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('SIGBREAK', shutdown);
    return;
  }

  if (command === 'connect-antigravity') {
    const resolvedCred = await resolveSavedBridgeCredential({
      bridgeUrl: stringFlag(flags, 'bridge-url'),
      token: stringFlag(flags, 'token'),
      profileDir: stringFlag(flags, 'profile-dir'),
      defaultBridgeUrlFallback: `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`
    });
    const bridgeUrl = resolvedCred.bridgeUrl;
    const repoId = stringFlag(
      flags,
      'repo-id',
      process.env.BRIDGE_REPO_ID ?? process.env.REPO_ANTIGRAVITY_CHATS_ID
    );
    const token = resolvedCred.token;
    const principalHeader = stringFlag(flags, 'principal', process.env.BRIDGE_PRINCIPAL);
    const brainDirsRaw = stringFlag(flags, 'brain-dir', process.env.ANTIGRAVITY_BRAIN_DIR);
    const brainDirs = brainDirsRaw
      ? brainDirsRaw
          .split(new RegExp(`[${path.delimiter === ';' ? ';,' : ':,'}]`))
          .map((d) => d.trim())
          .filter(Boolean)
      : undefined;
    const stateFile = stringFlag(
      flags,
      'state-file',
      process.env.ANTIGRAVITY_STATE_FILE ?? getDefaultAntigravityStateFile()
    )!;
    const pollMsRaw = stringFlag(flags, 'poll-ms', process.env.ANTIGRAVITY_POLL_MS);
    const pollIntervalMs = pollMsRaw ? Number.parseInt(pollMsRaw, 10) : undefined;
    const fromEnd = boolFlag(flags, 'from-end', 'ANTIGRAVITY_FROM_END');
    const once = boolFlag(flags, 'once');

    let defaultUsername: string;
    try {
      defaultUsername = os.userInfo().username || 'user';
    } catch {
      defaultUsername = 'user';
    }
    const defaultHumanId =
      stringFlag(flags, 'human-id', process.env.BRIDGE_PRINCIPAL) ?? `user:${defaultUsername}`;
    const defaultHumanName =
      stringFlag(flags, 'human-name') ??
      defaultHumanId.replace(/^(?:user|svc|system):/, '');

    if (!repoId) {
      console.error(
        'Error: --repo-id (or BRIDGE_REPO_ID / REPO_ANTIGRAVITY_CHATS_ID) is required for `n1-bridge connect-antigravity`.'
      );
      process.exitCode = 1;
      return;
    }

    const connector = new AntigravityChatConnector({
      brainDirs,
      stateFile,
      fromEnd,
      pollIntervalMs: Number.isFinite(pollIntervalMs) ? pollIntervalMs : undefined,
      defaultHumanId,
      defaultHumanName,
      target: {
        mode: 'http',
        bridgeUrl,
        repoId,
        token,
        principalHeader
      },
      onBatchShipped: (info) => {
        if (!once) {
          console.log(
            `[n1-bridge connect-antigravity] shipped ${info.acceptedCount} event(s) (${info.duplicateCount} dup) conv=${info.conversationId} line=${info.lineNumber} -> repo=${info.repoId}`
          );
        }
      },
      onError: (err) => {
        console.error(`[n1-bridge connect-antigravity] error: ${err.message}`);
      }
    });

    if (once) {
      const outcome = await connector.syncOnce();
      await connector.stop();
      console.log(JSON.stringify(outcome, null, 2));
      return;
    }

    await connector.start();
    console.log(
      `[n1-bridge connect-antigravity] watching ${connector.brainDirs.join(', ')} -> ${bridgeUrl} (repo=${repoId}, state=${stateFile})`
    );

    const shutdown = async () => {
      await connector.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGBREAK', () => void shutdown());
    return;
  }

  // Default: serve
  const version = await readPackageVersion();
  const cfg = await resolveBridgeServiceConfig({ flags });
  const logger = new BridgeLogger({
    format: cfg.logFormat,
    platform: cfg.platformInfo.platform,
    logFile: cfg.logFile
  });

  if (cfg.pidFile) {
    const pidTarget = path.resolve(cfg.pidFile);
    await fsp.mkdir(path.dirname(pidTarget), { recursive: true });
    await fsp.writeFile(pidTarget, `${process.pid}\n`, 'utf8');
  }

  const engine = new BridgeEngine({
    dataDir: cfg.dataDir,
    snapshotInterval: cfg.snapshotInterval,
    sse: {
      heartbeatMs: cfg.heartbeatMs,
      maxClientQueue: cfg.maxClientQueue
    }
  });

  await engine.start();

  let simulator: BridgeStreamSimulator | undefined;
  if (cfg.enableSimulator) {
    simulator = new BridgeStreamSimulator(engine);
    if (cfg.demo) {
      const { seeded } = await simulator.seedDemoTopologyIfEmpty();
      if (seeded) {
        logger.info('seeded demo multi-tenant RBAC topology & baseline Number One streams');
      }
      simulator.start(2200);
    }
  }

  const server = new BridgeHttpServer({
    engine,
    host: cfg.host,
    port: cfg.port,
    auth: {
      adminToken: cfg.adminToken,
      allowDevHeaderAuth: cfg.allowDevHeaderAuth,
      localAuth: cfg.localAuth,
      ...(cfg.googleOAuth ? { googleOAuth: cfg.googleOAuth } : {})
    },
    serveUi: cfg.serveUi,
    uiDir: cfg.uiDir,
    corsOrigin: cfg.corsOrigin,
    basePath: cfg.basePath,
    trustProxy: cfg.trustProxy,
    tls: cfg.tls,
    shutdownDrainMs: cfg.shutdownDrainMs,
    metricsPublic: cfg.metricsPublic,
    platform: cfg.platformInfo.platform,
    version,
    ...(cfg.maxBodyBytes !== undefined ? { maxBodyBytes: cfg.maxBodyBytes } : {}),
    ...(cfg.maxDecompressedBodyBytes !== undefined
      ? { maxDecompressedBodyBytes: cfg.maxDecompressedBodyBytes }
      : {}),
    simulator
  });

  const addr = await server.listen();
  logger.info('service listening', {
    url: addr.url,
    viewer: cfg.serveUi ? `${VIEWER_PRODUCT_NAME} (${addr.url}/)` : 'disabled (--api-only)',
    sseEndpoint: `${addr.url}/api/v1/sse`,
    healthEndpoint: `${addr.url}/api/v1/health/ready`,
    localAuth: cfg.localAuth !== false ? 'enabled' : 'disabled',
    googleOAuth: cfg.googleOAuth ? 'enabled' : 'disabled',
    platform: cfg.platformInfo.platform,
    dataDir: path.resolve(cfg.dataDir),
    version
  });
  if (cfg.googleOAuth) {
    const oauthMode = cfg.googleOAuth.clientSecret ? 'oauth_code' : 'gis';
    logger.info('google oauth enabled', {
      mode: oauthMode,
      ...(cfg.googleOAuth.clientSecret
        ? { callbackUrl: cfg.googleOAuth.redirectUri ?? `${addr.url}/api/v1/auth/google/callback` }
        : { authorizedOrigin: addr.url }),
      adminEmailCount: cfg.googleOAuth.adminEmails?.length ?? 1
    });
  }
  if (cfg.platformInfo.cloudFoundry) {
    logger.info('cloud-foundry runtime bound', {
      appName: cfg.platformInfo.cloudFoundry.applicationName,
      space: cfg.platformInfo.cloudFoundry.spaceName,
      instanceIndex: cfg.platformInfo.cloudFoundry.instanceIndex,
      uris: cfg.platformInfo.cloudFoundry.applicationUris
    });
  }
  if (cfg.demo) {
    logger.info('demo mode active: live stream simulator & principal switcher enabled');
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down gracefully', { signal, drainMs: cfg.shutdownDrainMs });
    await server.close();
    if (cfg.pidFile) {
      await fsp.rm(path.resolve(cfg.pidFile), { force: true }).catch(() => undefined);
    }
    await logger.flush();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
  process.on('message', (msg) => {
    if (msg === 'shutdown') void shutdown('IPC_SHUTDOWN');
  });
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
