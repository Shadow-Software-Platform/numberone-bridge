#!/usr/bin/env node
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AggregationGroupBy } from '../core/types.js';
import { BridgeEngine } from '../engine/bridge-engine.js';
import { resolveSavedBridgeCredential } from '../runtime/cli-credentials.js';
import { DEFAULT_BRIDGE_PORT, VIEWER_PRODUCT_NAME } from '../runtime/config.js';
import { BridgeHttpServer } from '../server/http-server.js';
import { BridgeStreamSimulator } from '../simulator/stream-simulator.js';
import { BridgeViewerSseClient } from './sse-client.js';
import { renderTerminalHud } from './terminal-hud.js';
import { BridgeViewerWebProxy, launchBrowserOrAppWindow } from './web-proxy.js';

export interface ViewerCliArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

export function parseViewerArgs(argv: string[]): ViewerCliArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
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
        const next = argv[i + 1];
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
  return { flags, positionals };
}

async function readVersion(): Promise<string> {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const pkgPath = path.resolve(dir, '../../package.json');
  try {
    const raw = await fsp.readFile(pkgPath, 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? '0.2.0';
  } catch {
    return '0.2.0';
  }
}

export function printViewerHelp(): void {
  console.log(`Bridge Main Viewer (${VIEWER_PRODUCT_NAME})
Real-time 100% SSE-driven Karen Optical HUD & Tenant Dashboard for Number One Bridge.
Runs natively as a Linux/Windows CLI HUD, Windows/Linux local web/app launcher,
or directly from the Number One Bridge service on port ${DEFAULT_BRIDGE_PORT}.

Usage:
  bridge-main-viewer [options]
  n1-bridge viewer [options]

Connection options:
  --url <url>                 Target Number One Bridge URL (default: BRIDGE_URL or http://127.0.0.1:${DEFAULT_BRIDGE_PORT})
  --token <token>             Bearer API or Admin token (default: BRIDGE_TOKEN)
  --principal <id>            Dev principal when server allows dev header auth (default: system:admin)
  --group-by <perspective>    Initial perspective: tenant | group | owner (default: tenant)
  --tenant <id>               Scope SSE stream to a single Tenant ID
  --group <id>                Scope SSE stream to a single Group ID
  --repo <id>                 Scope SSE stream to a single Repository ID

Mode options:
  --mode <mode>               auto | cli | web | embedded (default: auto)
  --cli / --tui               Launch real-time ANSI Terminal HUD (Linux CLI & Windows Terminal)
  --web                       Serve local bridge-main-viewer proxy and open in browser
  --app-window                Open in frameless Edge/Chrome desktop window mode (Windows & Linux)
  --direct                    Open target Bridge URL (:8080) directly in browser without local proxy
  --embedded                  Start a local Number One Bridge service on port ${DEFAULT_BRIDGE_PORT} and view it
  --demo                      With --embedded, seed demo topology & live simulated streams
  --listen-port <port>        Local proxy listen port for --web mode (default: 0 ephemeral)
  --no-open                   In --web mode, start proxy without auto-launching browser

CLI display & automation options:
  --once                      Receive initial SSE snapshot, print once, and exit
  --plain                     Single-pass non-fullscreen output (ideal for SSH/logs)
  --json                      Output snapshot / live SSE state as JSON
  --ndjson                    Stream every incoming SSE frame as newline-delimited JSON
  --fx                        Enable new event highlight effect (default: OFF)
  --no-color                  Disable ANSI color codes
  --ascii                     Use ASCII bars instead of Unicode block glyphs

Global options:
  -v, --version               Print version
  -h, --help                  Show this help message`);
}

function strFlag(flags: Record<string, string | boolean>, key: string, fallback?: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : fallback;
}

function hasFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === 'true';
}

function parseGroupBy(raw?: string): AggregationGroupBy {
  if (raw === 'group' || raw === 'owner' || raw === 'tenant') return raw;
  return 'tenant';
}

export async function runBridgeMainViewer(argv: string[]): Promise<void> {
  const { flags } = parseViewerArgs(argv);
  const version = await readVersion();

  if (flags.version) {
    console.log(`${VIEWER_PRODUCT_NAME} ${version}`);
    return;
  }

  if (flags.help) {
    printViewerHelp();
    return;
  }

  const resolvedCred = await resolveSavedBridgeCredential({
    bridgeUrl: strFlag(flags, 'url'),
    token: strFlag(flags, 'token'),
    profileDir: strFlag(flags, 'profile-dir'),
    defaultBridgeUrlFallback: `http://127.0.0.1:${process.env.BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT}`
  });
  const targetUrl = resolvedCred.bridgeUrl;
  const token = resolvedCred.token;
  const principal = strFlag(flags, 'principal', process.env.BRIDGE_PRINCIPAL ?? 'system:admin');
  const groupByInitial = parseGroupBy(strFlag(flags, 'group-by', 'tenant'));
  const tenantId = strFlag(flags, 'tenant');
  const groupId = strFlag(flags, 'group');
  const repoId = strFlag(flags, 'repo');

  const explicitMode = strFlag(flags, 'mode');
  const wantEmbedded = explicitMode === 'embedded' || hasFlag(flags, 'embedded');
  const wantCli =
    explicitMode === 'cli' ||
    hasFlag(flags, 'cli') ||
    hasFlag(flags, 'tui') ||
    hasFlag(flags, 'json') ||
    hasFlag(flags, 'ndjson') ||
    hasFlag(flags, 'plain') ||
    hasFlag(flags, 'once');
  const wantWeb =
    explicitMode === 'web' ||
    hasFlag(flags, 'web') ||
    hasFlag(flags, 'open') ||
    hasFlag(flags, 'app-window') ||
    hasFlag(flags, 'direct');

  // Auto mode: Windows interactive defaults to desktop/browser launcher; Linux/macOS defaults to CLI HUD
  const mode: 'embedded' | 'web' | 'cli' = wantEmbedded
    ? 'embedded'
    : wantCli
      ? 'cli'
      : wantWeb
        ? 'web'
        : process.platform === 'win32' && !process.env.WT_SESSION
          ? 'web'
          : 'cli';

  if (mode === 'embedded') {
    const demo = hasFlag(flags, 'demo');
    const port = Number.parseInt(strFlag(flags, 'port', String(DEFAULT_BRIDGE_PORT))!, 10);
    const dataDir = strFlag(flags, 'data-dir', process.env.BRIDGE_DATA_DIR ?? './.bridge-data')!;
    const engine = new BridgeEngine({ dataDir });
    await engine.start();
    let simulator: BridgeStreamSimulator | undefined;
    if (demo) {
      simulator = new BridgeStreamSimulator(engine);
      await simulator.seedDemoTopologyIfEmpty();
      simulator.start(2200);
    }
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: Number.isFinite(port) ? port : DEFAULT_BRIDGE_PORT,
      auth: { adminToken: token, allowDevHeaderAuth: demo || !token },
      serveUi: true,
      simulator,
      version,
      platform: 'standalone'
    });
    const addr = await server.listen();
    console.log(`[${VIEWER_PRODUCT_NAME}] embedded Bridge service live at ${addr.url}`);
    if (!hasFlag(flags, 'no-open')) {
      launchBrowserOrAppWindow(addr.url, { appWindow: hasFlag(flags, 'app-window') });
    }
    const shutdown = async () => {
      await server.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGBREAK', () => void shutdown());
    return;
  }

  if (mode === 'web') {
    if (hasFlag(flags, 'direct')) {
      console.log(`[${VIEWER_PRODUCT_NAME}] opening service default view: ${targetUrl}`);
      launchBrowserOrAppWindow(targetUrl, { appWindow: hasFlag(flags, 'app-window') });
      return;
    }

    const listenPort = Number.parseInt(strFlag(flags, 'listen-port', '0')!, 10);
    const proxy = new BridgeViewerWebProxy({
      targetBridgeUrl: targetUrl,
      listenPort: Number.isFinite(listenPort) ? listenPort : 0,
      token,
      principal,
      version
    });
    const addr = await proxy.listen();
    console.log(`[${VIEWER_PRODUCT_NAME}] local web viewer active at ${addr.url} -> ${targetUrl}`);
    if (!hasFlag(flags, 'no-open')) {
      launchBrowserOrAppWindow(addr.url, { appWindow: hasFlag(flags, 'app-window') });
    }
    const shutdown = async () => {
      await proxy.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGBREAK', () => void shutdown());
    return;
  }

  // CLI / Real-Time ANSI Terminal HUD mode (Linux & Windows Terminal)
  const jsonMode = hasFlag(flags, 'json');
  const ndjsonMode = hasFlag(flags, 'ndjson');
  const plainMode = hasFlag(flags, 'plain');
  const onceMode = hasFlag(flags, 'once');
  const useColor =
    !hasFlag(flags, 'no-color') &&
    !process.env.NO_COLOR &&
    Boolean(process.stdout.isTTY);
  const useAscii = hasFlag(flags, 'ascii');
  const interactiveTty = Boolean(process.stdout.isTTY) && !jsonMode && !ndjsonMode && !plainMode && !onceMode;

  let currentGroupBy: AggregationGroupBy = groupByInitial;
  let dashboardCollapsed = false;
  let fxEnabled = hasFlag(flags, 'fx'); // Default OFF
  let paused = false;
  let statusMessage = '';
  let renderTimer: NodeJS.Timeout | null = null;
  let cleanedUp = false;

  const client = new BridgeViewerSseClient({
    bridgeUrl: targetUrl,
    token,
    principal,
    groupBy: currentGroupBy,
    tenantId,
    groupId,
    repoId,
    onRawFrame: (frame) => {
      if (ndjsonMode) {
        console.log(JSON.stringify(frame));
      }
    },
    onUpdate: (state, eventType) => {
      if (onceMode && (eventType === 'snapshot' || eventType === 'resync' || eventType === 'transport.unauthorized')) {
        if (jsonMode) {
          console.log(JSON.stringify(state, null, 2));
        } else if (!ndjsonMode) {
          console.log(
            renderTerminalHud(state, {
              groupBy: currentGroupBy,
              dashboardCollapsed,
              fxEnabled,
              paused,
              color: useColor,
              ascii: useAscii,
              columns: process.stdout.columns
            })
          );
        }
        client.stop();
        if (eventType === 'transport.unauthorized') process.exitCode = 1;
        return;
      }

      if (ndjsonMode) return;
      if (paused) return;

      if (jsonMode) {
        if (eventType === 'snapshot' || eventType === 'stream.growth' || eventType === 'resync') {
          console.log(JSON.stringify(state));
        }
        return;
      }

      if (plainMode) {
        if (eventType === 'snapshot' || eventType === 'resync') {
          console.log(
            renderTerminalHud(state, {
              groupBy: currentGroupBy,
              dashboardCollapsed,
              fxEnabled,
              paused,
              color: useColor,
              ascii: useAscii,
              columns: process.stdout.columns
            })
          );
        } else if (eventType === 'stream.growth' && state.recentEvents[0]) {
          const ev = state.recentEvents[0];
          console.log(
            `[#${state.bridgeSeq}] ${ev.repoName} ${ev.type} (${ev.harness}) ^${ev.sizeBytes}B v${ev.latencyMs}ms ${ev.summary ?? ''}`
          );
        }
        return;
      }

      scheduleTtyRender();
    }
  });

  const drawTty = () => {
    if (!interactiveTty) return;
    const output = renderTerminalHud(client.getState(), {
      groupBy: currentGroupBy,
      dashboardCollapsed,
      fxEnabled,
      paused,
      color: useColor,
      ascii: useAscii,
      columns: process.stdout.columns,
      rows: process.stdout.rows,
      statusMessage
    });
    process.stdout.write('\x1b[H\x1b[2J' + output + '\n');
  };

  const scheduleTtyRender = () => {
    if (!interactiveTty || renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      drawTty();
    }, 90);
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (renderTimer) clearTimeout(renderTimer);
    client.stop();
    if (interactiveTty) {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
        try {
          process.stdin.setRawMode(false);
        } catch {
          // Ignore
        }
      }
      process.stdout.write('\x1b[?25h\x1b[?1049l');
    }
  };

  if (interactiveTty) {
    process.stdout.write('\x1b[?1049h\x1b[?25l');
    process.stdout.on('resize', drawTty);
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (key: string) => {
        if (key === '\u0003' || key === 'q' || key === 'Q') {
          cleanup();
          process.exit(0);
        } else if (key === 't') {
          currentGroupBy = 'tenant';
          statusMessage = 'Perspective: Tenant';
          drawTty();
        } else if (key === 'g') {
          currentGroupBy = 'group';
          statusMessage = 'Perspective: Group';
          drawTty();
        } else if (key === 'o') {
          currentGroupBy = 'owner';
          statusMessage = 'Perspective: Owner';
          drawTty();
        } else if (key === 'd') {
          dashboardCollapsed = !dashboardCollapsed;
          statusMessage = dashboardCollapsed ? 'Tenant dashboard collapsed' : 'Tenant dashboard expanded';
          drawTty();
        } else if (key === 'f') {
          fxEnabled = !fxEnabled;
          statusMessage = fxEnabled ? 'Event highlight FX ON' : 'Event highlight FX OFF';
          drawTty();
        } else if (key === 'p') {
          paused = !paused;
          statusMessage = paused ? 'Display paused (SSE stays connected)' : 'Display resumed';
          drawTty();
        } else if (key === 'r') {
          statusMessage = 'Resyncing SSE cursor...';
          client.forceResync();
          drawTty();
        } else if (key === 'v') {
          statusMessage = 'Verifying SHA-256 event journal...';
          drawTty();
          void client.sendVerifyIntegrity().then((rep) => {
            statusMessage = rep
              ? `Journal ${rep.valid ? 'VERIFIED' : 'INVALID'} (${rep.totalEvents} ev)`
              : 'Verify failed (check permissions)';
            drawTty();
          });
        }
      });
    }
    drawTty();
  }

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGBREAK', () => {
    cleanup();
    process.exit(0);
  });

  client.start();
}

async function maybeRunCli(): Promise<void> {
  if (!process.argv[1]) return;
  try {
    const [entryReal, selfReal] = await Promise.all([
      fsp.realpath(process.argv[1]),
      fsp.realpath(fileURLToPath(import.meta.url))
    ]);
    if (entryReal !== selfReal) return;
  } catch {
    if (path.resolve(process.argv[1]) !== path.resolve(fileURLToPath(import.meta.url))) {
      return;
    }
  }
  await runBridgeMainViewer(process.argv.slice(2));
}

void maybeRunCli().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
