#!/usr/bin/env node
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NumberOneWorkspaceConnector } from './connector/workspace-connector.js';
import { BridgeEngine } from './engine/bridge-engine.js';
import { BridgeHttpServer } from './server/http-server.js';
import { BridgeStreamSimulator } from './simulator/stream-simulator.js';

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  let command = 'serve';
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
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
    if (positionals.length === 0 && ['serve', 'connect', 'verify', 'replay'].includes(arg)) {
      command = arg;
    } else {
      positionals.push(arg);
    }
  }

  return { command, flags, positionals };
}

async function readPackageVersion(): Promise<string> {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const pkgPath = path.resolve(dir, '../package.json');
  const raw = await fsp.readFile(pkgPath, 'utf8');
  const parsed = JSON.parse(raw) as { version?: string };
  return parsed.version ?? '0.1.0';
}

function printHelp(): void {
  console.log(`Number One Bridge (n1-bridge)
Event-sourced, non-blocking aggregation bridge & real-time SSE control plane for Number One streams.

Usage:
  n1-bridge serve [options]       Start the non-blocking HTTP + SSE server
  n1-bridge connect [options]     Watch a local .numberone workspace and ship events to Bridge
  n1-bridge verify [options]      Verify cryptographic SHA-256 hash chain of the Bridge journal
  n1-bridge replay [options]      Rebuild CQRS projection snapshot deterministically from journal

Serve options:
  --host <addr>                   Bind address (default: BRIDGE_HOST or 127.0.0.1)
  --port <num>                    Listen port (default: BRIDGE_PORT or 4100)
  --data-dir <dir>                Event journal directory (default: BRIDGE_DATA_DIR or ./.bridge-data)
  --admin-token <token>           Admin bearer token (default: BRIDGE_ADMIN_TOKEN)
  --dev-auth                      Enable X-Bridge-Principal header switching (dev/demo only)
  --demo                          Seed multi-tenant demo topology, enable dev auth & live stream simulator
  --api-only                      Disable built-in static UI (for hosting VectorUX externally)
  --cors-origin <origin>          Set Access-Control-Allow-Origin header

Connect options:
  --workspace <dir>               Path to a workspace containing .numberone/ (default: .)
  --bridge-url <url>              Target Bridge server URL (default: http://127.0.0.1:4100)
  --repo-id <id>                  Target registered Bridge repository ID (required)
  --token <token>                 Bearer API token for ingestion
  --principal <id>                Dev principal header (if Bridge runs with --dev-auth)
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

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);

  if (flags.version) {
    console.log(await readPackageVersion());
    return;
  }

  if (flags.help) {
    printHelp();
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

  if (command === 'connect') {
    const workspaceDir = stringFlag(flags, 'workspace', '.')!;
    const bridgeUrl = stringFlag(flags, 'bridge-url', process.env.BRIDGE_URL ?? 'http://127.0.0.1:4100')!;
    const repoId = stringFlag(flags, 'repo-id', process.env.BRIDGE_REPO_ID);
    const token = stringFlag(flags, 'token', process.env.BRIDGE_TOKEN);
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
    return;
  }

  // Default: serve
  const demo = boolFlag(flags, 'demo');
  const host = stringFlag(flags, 'host', process.env.BRIDGE_HOST ?? '127.0.0.1')!;
  const port = Number.parseInt(stringFlag(flags, 'port', process.env.BRIDGE_PORT ?? '4100')!, 10);
  const adminToken = stringFlag(flags, 'admin-token', process.env.BRIDGE_ADMIN_TOKEN);
  const allowDevHeaderAuth =
    demo || boolFlag(flags, 'dev-auth', 'BRIDGE_ALLOW_DEV_HEADER_AUTH');
  const serveUi = !boolFlag(flags, 'api-only') && process.env.BRIDGE_SERVE_UI !== 'false';
  const corsOrigin = stringFlag(flags, 'cors-origin', process.env.BRIDGE_CORS_ORIGIN);
  const enableSimulator = demo || boolFlag(flags, 'simulator', 'BRIDGE_ENABLE_SIMULATOR');
  const heartbeatMs = Number.parseInt(
    process.env.BRIDGE_SSE_HEARTBEAT_MS ?? (demo ? '5000' : '15000'),
    10
  );
  const maxClientQueue = Number.parseInt(process.env.BRIDGE_SSE_MAX_CLIENT_QUEUE ?? '256', 10);
  const snapshotInterval = Number.parseInt(process.env.BRIDGE_SNAPSHOT_INTERVAL ?? '500', 10);

  const engine = new BridgeEngine({
    dataDir,
    snapshotInterval: Number.isFinite(snapshotInterval) ? snapshotInterval : 500,
    sse: {
      heartbeatMs: Number.isFinite(heartbeatMs) ? heartbeatMs : 15000,
      maxClientQueue: Number.isFinite(maxClientQueue) ? maxClientQueue : 256
    }
  });

  await engine.start();

  let simulator: BridgeStreamSimulator | undefined;
  if (enableSimulator) {
    simulator = new BridgeStreamSimulator(engine);
    if (demo) {
      const { seeded } = await simulator.seedDemoTopologyIfEmpty();
      if (seeded) {
        console.log('[n1-bridge] seeded demo multi-tenant RBAC topology & baseline Number One streams');
      }
      simulator.start(2200);
    }
  }

  const server = new BridgeHttpServer({
    engine,
    host,
    port: Number.isFinite(port) ? port : 4100,
    auth: {
      adminToken,
      allowDevHeaderAuth
    },
    serveUi,
    corsOrigin,
    simulator
  });

  const addr = await server.listen();
  console.log(`[n1-bridge] listening on ${addr.url} (dataDir=${path.resolve(dataDir)})`);
  console.log(`[n1-bridge] SSE endpoint: ${addr.url}/api/v1/sse`);
  if (demo) {
    console.log('[n1-bridge] Demo mode active: live stream simulator & principal switcher enabled');
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[n1-bridge] shutting down gracefully...');
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
