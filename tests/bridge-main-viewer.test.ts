import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';
import { BridgeStreamSimulator } from '../src/simulator/stream-simulator.js';
import { BridgeViewerSseClient, ViewerStateSnapshot } from '../src/viewer/sse-client.js';
import { renderBiDirectionalTerminalBars, renderTerminalHud } from '../src/viewer/terminal-hud.js';
import { BridgeViewerWebProxy, validateLaunchUrl } from '../src/viewer/web-proxy.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];
const activeProxies: BridgeViewerWebProxy[] = [];
const activeClients: BridgeViewerSseClient[] = [];

afterEach(async () => {
  while (activeClients.length > 0) activeClients.pop()!.stop();
  while (activeProxies.length > 0) await activeProxies.pop()!.close();
  while (activeServers.length > 0) await activeServers.pop()!.close();
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('bridge-main-viewer (Linux CLI HUD, Windows/Linux Local Web Proxy & Service Default View)', () => {
  it('streams live SSE telemetry via BridgeViewerSseClient and renders ANSI Terminal HUD with upwards green size & downwards red latency bars', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-viewer-cli-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const simulator = new BridgeStreamSimulator(engine);
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      platform: 'linux-systemd',
      version: '0.1.0',
      auth: { adminToken: 'viewer-test-token', allowDevHeaderAuth: false },
      simulator
    });
    activeServers.push(server);
    const { url } = await server.listen();
    await simulator.seedDemoTopologyIfEmpty();

    let lastSnapshot: ViewerStateSnapshot | null = null;
    let resolveSnap!: () => void;
    const snapReady = new Promise<void>((r) => {
      resolveSnap = r;
    });

    const client = new BridgeViewerSseClient({
      bridgeUrl: url,
      token: 'viewer-test-token',
      onUpdate: (state, eventType) => {
        lastSnapshot = state;
        if (eventType === 'snapshot') resolveSnap();
      }
    });
    activeClients.push(client);
    client.start();

    await snapReady;
    expect(lastSnapshot).not.toBeNull();
    expect(lastSnapshot!.connectionState).toBe('live');
    expect(lastSnapshot!.streams.length).toBe(6);
    expect(lastSnapshot!.streams[0]!.sizeBars.some((n) => n > 0)).toBe(true);
    expect(lastSnapshot!.streams[0]!.latencyBars.some((n) => n > 0)).toBe(true);
    expect(lastSnapshot!.server.viewerName).toBe('bridge-main-viewer');
    expect(lastSnapshot!.server.platform).toBe('linux-systemd');

    // Render colored Unicode Terminal HUD (FX OFF default)
    const hud = renderTerminalHud(lastSnapshot!, {
      groupBy: 'tenant',
      dashboardCollapsed: false,
      fxEnabled: false,
      paused: false,
      color: true,
      ascii: false,
      columns: 112
    });
    expect(hud).toContain('bridge-main-viewer');
    expect(hud).toContain('FX OFF');
    expect(hud).toContain('↑SIZE(green)');
    expect(hud).toContain('↓LAT(red)');
    expect(hud).toContain('TENANT DASHBOARD');
    expect(hud).toContain('\x1b[92m'); // upwards green size bars
    expect(hud).toContain('\x1b[91m'); // downwards red latency bars

    // ASCII / no-color fallback for legacy Windows cmd.exe / piped automation
    const asciiBars = renderBiDirectionalTerminalBars([120, 480], [50, 220], {
      color: false,
      ascii: true,
      slots: 6
    });
    expect(asciiBars.upSize.startsWith('^')).toBe(true);
    expect(asciiBars.downLatency.startsWith('v')).toBe(true);
    expect(asciiBars.upSize).not.toContain('\x1b[');

    // Verify integrity write command from CLI viewer
    const report = await client.sendVerifyIntegrity();
    expect(report?.valid).toBe(true);
  });

  it('proxies bridge-main-viewer static assets and unbuffered SSE with server-side Bearer auth via BridgeViewerWebProxy', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-viewer-proxy-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const simulator = new BridgeStreamSimulator(engine);
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'remote-prod-secret', allowDevHeaderAuth: false },
      simulator
    });
    activeServers.push(server);
    const { url: remoteUrl } = await server.listen();
    await simulator.seedDemoTopologyIfEmpty();

    const proxy = new BridgeViewerWebProxy({
      targetBridgeUrl: remoteUrl,
      token: 'remote-prod-secret',
      listenPort: 0
    });
    activeProxies.push(proxy);
    const { url: localViewerUrl } = await proxy.listen();

    // Serves bridge-main-viewer HTML and injected config locally
    const htmlRes = await fetch(`${localViewerUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('bridge-main-viewer');

    const cfgRes = await fetch(`${localViewerUrl}/viewer-config.js`);
    expect(cfgRes.status).toBe(200);
    const cfgText = await cfgRes.text();
    expect(cfgText).toContain(remoteUrl);
    expect(cfgText).toContain('"proxyManagedAuth":true');

    // Transparently proxies SSE stream with injected Authorization header (no token needed in client URL!)
    const ac = new AbortController();
    const sseRes = await fetch(`${localViewerUrl}/api/v1/sse?groupBy=tenant`, {
      headers: { Accept: 'text/event-stream' },
      signal: ac.signal
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let chunkText = '';
    while (true) {
      const snapIdx = chunkText.indexOf('event: snapshot');
      if (snapIdx !== -1 && chunkText.indexOf('\n\n', snapIdx) !== -1) break;
      const { value, done } = await reader.read();
      if (done) break;
      chunkText += decoder.decode(value, { stream: true });
    }
    ac.abort();
    expect(chunkText).toContain('event: snapshot');
    expect(chunkText).toContain('bridge-main-viewer');
  });

  it('executes compiled bridge-main-viewer CLI binary (--cli --once --json) and n1-bridge service subcommand cleanly', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-viewer-bin-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const simulator = new BridgeStreamSimulator(engine);
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'cli-secret', allowDevHeaderAuth: false },
      simulator
    });
    activeServers.push(server);
    const { url } = await server.listen();
    await simulator.seedDemoTopologyIfEmpty();

    const viewerBin = path.resolve(process.cwd(), 'dist/viewer/cli.js');
    const bridgeBin = path.resolve(process.cwd(), 'dist/cli.js');

    const { stdout } = await execFileAsync(process.execPath, [
      viewerBin,
      '--cli',
      '--once',
      '--json',
      '--url',
      url,
      '--token',
      'cli-secret'
    ]);
    const parsed = JSON.parse(stdout) as ViewerStateSnapshot;
    expect(parsed.connectionState).toBe('live');
    expect(parsed.streams.length).toBe(6);

    const { stdout: statusOut } = await execFileAsync(process.execPath, [
      bridgeBin,
      'service',
      'status',
      '--url',
      url
    ]);
    const statusJson = JSON.parse(statusOut) as { reachable: boolean; health: { viewer: string } };
    expect(statusJson.reachable).toBe(true);
    expect(statusJson.health.viewer).toBe('bridge-main-viewer');
  });

  it('rejects non-http(s) schemes and shell metacharacters in validateLaunchUrl', () => {
    expect(validateLaunchUrl('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080/');
    expect(validateLaunchUrl('https://bridge.corp.example.com:8080')).toBe(
      'https://bridge.corp.example.com:8080/'
    );
    expect(() => validateLaunchUrl('javascript:alert(1)')).toThrow(/unsupported/i);
    expect(() => validateLaunchUrl('file:///etc/passwd')).toThrow(/unsupported/i);
    expect(() => validateLaunchUrl('http://127.0.0.1:8080/?a=1&b=2')).toThrow(/unsafe/i);
    expect(() => validateLaunchUrl('http://127.0.0.1:8080/"&calc.exe')).toThrow(/unsafe/i);
  });
});
