import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';
import { BridgeStreamSimulator } from '../src/simulator/stream-simulator.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

function findChrome(): string | null {
  const envBin = process.env.CHROME_BIN || process.env.CHROMIUM_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser'
        ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {
      // Ignore transient OS file-handle release race on temp profile cleanup
    }
  }
});

describe('Production Three.js 3-Mode Bridge UI, Click-to-Focus & Non-Grid Telemetry E2E', () => {
  it('serves local /vendor/three-runtime.js + /js/bridge-3d-stage.js and synchronizes bottom-grid click-to-focus with high-res Visualization Details', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-3de2e-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const simulator = new BridgeStreamSimulator(engine);
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'admin-tok', allowDevHeaderAuth: true },
      simulator
    });
    activeServers.push(server);

    const { url } = await server.listen();
    await simulator.seedDemoTopologyIfEmpty();
    await simulator.emitBurst(12);

    // 1. Verify local zero-CDN Three.js vendor runtime & 3D stage module serve cleanly
    const vendorRes = await fetch(`${url}/vendor/three-runtime.js`);
    expect(vendorRes.status).toBe(200);
    expect(vendorRes.headers.get('content-type')).toContain('application/javascript');
    const stageRes = await fetch(`${url}/js/bridge-3d-stage.js`);
    expect(stageRes.status).toBe(200);

    // Verify path traversal guard on /vendor/
    const travRes = await fetch(`${url}/vendor/..%2Fpackage.json`);
    expect(travRes.status).toBe(403);

    const chromeBin = findChrome();
    if (!chromeBin) return;

    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-3dcdp-'));
    tempDirs.push(profileDir);

    const proc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        '--window-size=1440,920',
        'about:blank'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    try {
      const portFile = path.join(profileDir, 'DevToolsActivePort');
      const wsUrl = await new Promise<string>((resolve, reject) => {
        const deadline = Date.now() + 20_000;
        const timer = setInterval(async () => {
          if (Date.now() > deadline) {
            clearInterval(timer);
            reject(new Error('Timed out waiting for Chrome DevToolsActivePort'));
            return;
          }
          if (fs.existsSync(portFile)) {
            const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
            const port = Number(lines[0]);
            if (port > 0) {
              clearInterval(timer);
              const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
                type: string;
                webSocketDebuggerUrl?: string;
              }>;
              const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
              resolve(page!.webSocketDebuggerUrl!);
            }
          }
        }, 100);
      });

      const ws = new WebSocket(wsUrl);
      await new Promise<void>((r) => ws.addEventListener('open', () => r(), { once: true }));
      let nextId = 1;
      const pending = new Map<number, (val: Record<string, unknown>) => void>();
      const errors: string[] = [];
      ws.addEventListener('message', (evt) => {
        const msg = JSON.parse(String(evt.data)) as {
          id?: number;
          result?: Record<string, unknown>;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.id && pending.has(msg.id)) {
          const fn = pending.get(msg.id)!;
          pending.delete(msg.id);
          fn(msg.result ?? {});
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          errors.push(JSON.stringify(msg.params));
        }
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          errors.push(JSON.stringify(msg.params.args));
        }
      });

      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const id = nextId++;
          pending.set(id, resolve);
          ws.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async <T = unknown>(expression: string): Promise<T> => {
        const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        return (res.result as { value?: T })?.value as T;
      };

      await send('Page.enable');
      await send('Runtime.enable');
      await send('Page.navigate', { url });

      // Wait for SSE hydration and stream rows in bottom grid
      const deadline = Date.now() + 12_000;
      let rowCount = 0;
      while (Date.now() < deadline) {
        rowCount = await evalJs<number>('document.querySelectorAll(".stream-entry[data-repo-id]").length');
        if (rowCount >= 6) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(rowCount).toBeGreaterThanOrEqual(6);

      // Verify ZERO manual user geophysical configuration controls exist in DOM (strictly event-driven)
      const manualControlsCount = await evalJs<number>(`
        [
          'viz3d-stress-slider',
          'viz3d-btn-green',
          'viz3d-btn-drought',
          'viz3d-btn-quake',
          'viz3d-btn-tsunami',
          'viz-det-quake-btn',
          'viz-det-tsunami-btn'
        ].filter((id) => Boolean(document.getElementById(id))).length
      `);
      expect(manualControlsCount).toBe(0);

      // Verify initial Fleet Telemetry Details panel renders non-grid metrics & 70% green water ratio
      const fleetText = await evalJs<string>('document.getElementById("viz-focus-details")?.textContent || ""');
      expect(fleetText).toContain('WATER / LAND');
      expect(fleetText).toContain('70% / 30%');
      expect(fleetText).toContain('TOKENS');
      expect(fleetText).toContain('CODE CHURN');

      // Click first bottom-grid row -> verifies click-to-focus updates focused row + non-grid details panel WITHOUT opening blocking drawer
      const firstRepoId = await evalJs<string>(
        'document.querySelector(".stream-entry[data-repo-id]")?.dataset.repoId || ""'
      );
      expect(firstRepoId).toBeTruthy();

      await evalJs(`document.querySelector('.stream-entry[data-repo-id="${firstRepoId}"] .matrix-row').click()`);

      let focusCheck = {
        focusedRow: false,
        drawerOpen: false,
        detailsText: '',
        clearBtnVisible: false
      };
      const focusDeadline = Date.now() + 5_000;
      while (Date.now() < focusDeadline) {
        focusCheck = await evalJs<typeof focusCheck>(`({
          focusedRow: document.querySelector('.stream-entry[data-repo-id="${firstRepoId}"] .matrix-row')?.classList.contains('is-focused') || false,
          drawerOpen: document.getElementById('inspector-drawer')?.classList.contains('is-open') || false,
          detailsText: document.getElementById('viz-focus-details')?.textContent || '',
          clearBtnVisible: !(document.getElementById('viz3d-clear-focus-btn')?.hidden ?? true)
        })`);
        if (focusCheck.focusedRow && focusCheck.detailsText.includes('p50 / p95')) break;
        await new Promise((r) => setTimeout(r, 80));
      }

      expect(focusCheck.focusedRow).toBe(true);
      expect(focusCheck.drawerOpen).toBe(false);
      expect(focusCheck.clearBtnVisible).toBe(true);
      expect(focusCheck.detailsText).toContain('p50 / p95');
      expect(focusCheck.detailsText).toContain('AGENTS / SAT');
      expect(focusCheck.detailsText).toContain('SEISMIC (LIVE)');
      expect(focusCheck.detailsText).toContain('SURGE (LIVE)');
      expect(focusCheck.detailsText).not.toContain('Sim Quake Here');
      expect(focusCheck.detailsText).not.toContain('Sim Tsunami Here');

      // Emit a REAL exec.crashed + high-latency event via HTTP API -> verifies live SSE automatically triggers Earthquake + Drought water recession
      const crashRes = await fetch(`${url}/api/v1/repos/${encodeURIComponent(firstRepoId)}/streams/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-tok'
        },
        body: JSON.stringify({
          type: 'exec.crashed',
          harness: 'antigravity',
          summary: 'Fatal SIGSEGV in test runner',
          payload: { exitCode: 139, latencyMs: 2400 }
        })
      });
      expect(crashRes.status).toBe(202);

      // Emit a REAL release.published event via HTTP API -> verifies live SSE automatically triggers Tsunami wave
      const waveRes = await fetch(`${url}/api/v1/repos/${encodeURIComponent(firstRepoId)}/streams/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-tok'
        },
        body: JSON.stringify({
          type: 'release.published',
          harness: 'github',
          summary: 'Published release v1.4.0 across fleet',
          payload: { version: '1.4.0' }
        })
      });
      expect(waveRes.status).toBe(202);

      let geoCheck: {
        waterPct: number;
        quakeType: string | null;
        tsunamiType: string | null;
        liveEventPulseCount: number;
        detailsText: string;
        poiText: string;
      } = { waterPct: 70, quakeType: null, tsunamiType: null, liveEventPulseCount: 0, detailsText: '', poiText: '' };
      const geoDeadline = Date.now() + 5_000;
      while (Date.now() < geoDeadline) {
        geoCheck = await evalJs<typeof geoCheck>(`(() => {
          const st = window.__BRIDGE_3D__?.getState();
          return {
            waterPct: st?.waterPct ?? 70,
            quakeType: st?.quakeActive?.eventType || null,
            tsunamiType: st?.tsunamiActive?.eventType || null,
            liveEventPulseCount: st?.liveEventPulseCount ?? 0,
            detailsText: document.getElementById('viz-focus-details')?.textContent || '',
            poiText: document.getElementById('hud-poi-panel')?.textContent || ''
          };
        })()`);
        if (
          geoCheck.quakeType === 'exec.crashed' &&
          geoCheck.tsunamiType === 'release.published' &&
          geoCheck.waterPct < 70 &&
          geoCheck.liveEventPulseCount >= 2 &&
          geoCheck.poiText.includes('Published release v1.4.0 across fleet')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }

      expect(geoCheck.quakeType).toBe('exec.crashed');
      expect(geoCheck.tsunamiType).toBe('release.published');
      expect(geoCheck.waterPct).toBeLessThan(70);
      expect(geoCheck.liveEventPulseCount).toBeGreaterThanOrEqual(2);
      expect(geoCheck.detailsText).toContain('QUAKE · exec.crashed');
      expect(geoCheck.detailsText).toContain('TSUNAMI · release.published');
      expect(geoCheck.poiText).toContain('Published release v1.4.0 across fleet');

      // Clicking "Inspect" inside Visualization Details still opens the full Inspector Drawer cleanly
      await evalJs('document.getElementById("viz-det-inspect-btn")?.click()');
      let inspectorOpen = false;
      const inspDeadline = Date.now() + 5_000;
      while (Date.now() < inspDeadline) {
        inspectorOpen = await evalJs<boolean>(
          'document.getElementById("inspector-drawer")?.classList.contains("is-open") || false'
        );
        if (inspectorOpen) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(inspectorOpen).toBe(true);

      // Zero console or page exceptions (including graceful --disable-gpu WebGL handling!)
      expect(errors).toEqual([]);
      ws.close();
    } finally {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.killed) {
          setTimeout(resolve, 150);
          return;
        }
        const timer = setTimeout(resolve, 1500);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }, 30_000);
});
