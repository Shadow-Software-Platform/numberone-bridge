import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';
import { BridgeViewerWebProxy } from '../src/viewer/web-proxy.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];
const activeMockServers: Server[] = [];
const activeProxies: BridgeViewerWebProxy[] = [];
const activeBrowsers: Array<{ proc: ChildProcess; ws?: WebSocket }> = [];

function findChromiumBinary(): string | null {
  const envBin = process.env.CHROME_BIN || process.env.CHROMIUM_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium'
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium'
          ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

class MinimalCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  public readonly consoleErrors: string[] = [];
  public readonly pageErrors: string[] = [];
  public readonly networkRequests: Array<{ method: string; url: string; status?: number }> = [];
  private readonly reqById = new Map<string, { method: string; url: string; status?: number }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === 'number') {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || 'CDP error'));
          else slot.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled') {
        const type = String(msg.params?.type ?? '');
        if (type === 'error') {
          const args = (msg.params?.args as Array<{ value?: unknown; description?: string }>) ?? [];
          this.consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
        }
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || 'Uncaught page exception');
      } else if (msg.method === 'Network.requestWillBeSent') {
        const reqId = String(msg.params?.requestId ?? '');
        const req = msg.params?.request as { method?: string; url?: string } | undefined;
        if (reqId && req?.url) {
          const entry = { method: String(req.method ?? 'GET'), url: req.url };
          this.reqById.set(reqId, entry);
          this.networkRequests.push(entry);
        }
      } else if (msg.method === 'Network.responseReceived') {
        const reqId = String(msg.params?.requestId ?? '');
        const resp = msg.params?.response as { status?: number } | undefined;
        const entry = this.reqById.get(reqId);
        if (entry && typeof resp?.status === 'number') {
          entry.status = resp.status;
        }
      }
    });
  }

  public static async launch(url: string, initScript?: string): Promise<MinimalCdpClient> {
    const chromeBin = findChromiumBinary();
    if (!chromeBin) {
      throw new Error('No Chrome/Chromium binary available.');
    }
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-cdp-'));
    tempDirs.push(profileDir);

    const chromeEnv: NodeJS.ProcessEnv = { ...process.env };
    delete chromeEnv.DBUS_SESSION_BUS_ADDRESS;

    const proc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--disable-extensions',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-component-update',
        '--no-first-run',
        '--no-default-browser-check',
        '--password-store=basic',
        '--use-mock-keychain',
        '--metrics-recording-only',
        '--mute-audio',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        '--window-size=1440,920',
        'about:blank'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: chromeEnv }
    );
    const entry: { proc: ChildProcess; ws?: WebSocket } = { proc };
    activeBrowsers.push(entry);

    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    const wsEndpoint = await new Promise<string>((resolve, reject) => {
      let stderrBuf = '';
      let settled = false;
      const done = (err: Error | null, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(portPoller);
        if (err) reject(err);
        else resolve(value!);
      };

      const timer = setTimeout(() => {
        done(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr:\n${stderrBuf}`));
      }, 30_000);

      const portPoller = setInterval(() => {
        try {
          if (fs.existsSync(activePortFile)) {
            const lines = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
            const port = Number(lines[0]);
            const wsPath = lines[1];
            if (Number.isInteger(port) && port > 0 && wsPath) {
              done(null, `ws://127.0.0.1:${port}${wsPath}`);
            }
          }
        } catch {
          // wait for next tick
        }
      }, 100);

      proc.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m?.[1]) {
          done(null, m[1]);
        }
      });
      proc.once('exit', (code) => {
        done(new Error(`Chrome exited prematurely (${code}). stderr:\n${stderrBuf}`));
      });
    });

    const parsed = new URL(wsEndpoint);
    const listRes = await fetch(`http://127.0.0.1:${parsed.port}/json/list`);
    const targets = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Could not locate Chrome page debugging target.');
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    entry.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting CDP WebSocket')), 8000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket connection failed'));
      });
    });

    const client = new MinimalCdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    if (initScript) {
      await client.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
    }
    await client.send('Page.navigate', { url });
    return client;
  }

  public send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  public async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    const ex = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (ex) {
      throw new Error(`Browser eval failed: ${ex.exception?.description || ex.text || 'unknown'}`);
    }
    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  public async waitForCondition(expression: string, timeoutMs = 10_000, label = expression): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean(${expression})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for browser condition: ${label}`);
  }
}

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) sorted[k] = canonicalize(val);
    }
    return sorted;
  }
  return v;
}

function makeHashChainedEvent(
  prevHash: string,
  seq: number,
  fields: {
    id: string;
    timestamp: string;
    type: string;
    summary: string;
    harness?: string;
    payload?: Record<string, unknown>;
  }
) {
  const base = {
    schemaVersion: 1,
    id: fields.id,
    seq,
    timestamp: fields.timestamp,
    type: fields.type,
    actor: { kind: 'ai-agent', id: 'agent-e2e', name: 'E2E Agent' },
    harness: fields.harness ?? 'antigravity',
    sessionId: 'sess-e2e-ui',
    summary: fields.summary,
    affectedPaths: [],
    tags: ['e2e'],
    payload: fields.payload ?? {},
    prevHash
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify(canonicalize(base))).digest('hex');
  return { ...base, hash };
}

async function seedLiveBridge() {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-e2e-'));
  tempDirs.push(dataDir);
  const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
  const server = new BridgeHttpServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    auth: { adminToken: 'e2e-admin-tok', allowDevHeaderAuth: true }
  });
  activeServers.push(server);
  const addr = await server.listen();
  const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-admin-tok' };

  const tenant = (
    (await (
      await fetch(`${addr.url}/api/v1/tenants`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'shadow-platform', name: 'Shadow Platform', ownerId: 'user:raul' })
      })
    ).json()) as { tenant: { tenantId: string } }
  ).tenant;

  const catA = (
    (await (
      await fetch(`${addr.url}/api/v1/tenants/${tenant.tenantId}/groups`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'alpha-ops', name: 'Alpha Ops', ownerId: 'user:raul' })
      })
    ).json()) as { group: { groupId: string; name: string } }
  ).group;

  const catB = (
    (await (
      await fetch(`${addr.url}/api/v1/tenants/${tenant.tenantId}/groups`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'beta-core', name: 'Beta Core', ownerId: 'user:raul' })
      })
    ).json()) as { group: { groupId: string; name: string } }
  ).group;

  const repo = (
    (await (
      await fetch(`${addr.url}/api/v1/groups/${catA.groupId}/repos`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'numberone-core', name: 'numberone-core', ownerId: 'user:raul' })
      })
    ).json()) as { repo: { repoId: string; name: string } }
  ).repo;

  const now = Date.now();
  const oldTs = new Date(now - 20 * 60_000).toISOString();
  const recentTs1 = new Date(now - 10_000).toISOString();
  const recentTs2 = new Date(now - 5_000).toISOString();

  const ev1 = makeHashChainedEvent('0'.repeat(64), 1, {
    id: 'ev-hist-1',
    timestamp: oldTs,
    type: 'lesson.captured',
    summary: 'Historical baseline lesson from 20m ago'
  });
  const ev2 = makeHashChainedEvent(ev1.hash, 2, {
    id: 'ev-task-root',
    timestamp: recentTs1,
    type: 'harness.switched',
    summary: 'Orchestrator started verification workflow',
    payload: {
      agent: {
        id: 'agent-orch',
        name: 'Orchestrator',
        role: 'coordinator',
        kind: 'primary',
        harness: 'antigravity',
        status: 'running',
        rootAgentId: 'agent-orch',
        taskStreamId: 'task-orch-1'
      },
      taskStream: {
        id: 'task-orch-1',
        title: 'Run end-to-end verification',
        kind: 'workflow',
        phase: 'spawn',
        status: 'running',
        agentId: 'agent-orch',
        agentName: 'Orchestrator',
        rootTaskStreamId: 'task-orch-1',
        harness: 'antigravity',
        progressPct: 40
      }
    }
  });
  const ev3 = makeHashChainedEvent(ev2.hash, 3, {
    id: 'ev-subproc-1',
    timestamp: recentTs2,
    type: 'exec.started',
    summary: 'Spawned vitest subprocess',
    payload: {
      command: 'npx vitest run',
      pid: 55101,
      agent: {
        id: 'agent-proc',
        name: 'Vitest Runner',
        role: 'subprocess',
        kind: 'subprocess',
        harness: 'antigravity',
        status: 'running',
        parentAgentId: 'agent-orch',
        rootAgentId: 'agent-orch',
        taskStreamId: 'task-proc-1',
        parentTaskStreamId: 'task-orch-1'
      },
      taskStream: {
        id: 'task-proc-1',
        title: 'npx vitest run',
        kind: 'subprocess',
        phase: 'start',
        status: 'running',
        agentId: 'agent-proc',
        agentName: 'Vitest Runner',
        parentTaskStreamId: 'task-orch-1',
        parentAgentId: 'agent-orch',
        rootTaskStreamId: 'task-orch-1',
        harness: 'antigravity',
        command: 'npx vitest run',
        pid: 55101
      }
    }
  });

  const ev4 = makeHashChainedEvent(ev3.hash, 4, {
    id: 'ev-prompt-trace-1',
    timestamp: new Date(now - 2_000).toISOString(),
    type: 'chat.turn',
    summary: 'Prompt: Verify Antigravity trace rendering',
    payload: {
      promptId: 'prm_e2e_001',
      input: 'Verify <script>escaped</script> prompt input rendering',
      inference: 'Checking prompt trace projection and escaped HTML blocks',
      output: 'All three prompt trace blocks rendered safely.',
      model: 'gemini-2.5-pro',
      latencyMs: 412
    }
  });

  const ingestRes = await fetch(`${addr.url}/api/v1/repos/${repo.repoId}/streams/events`, {
    method: 'POST',
    headers: hdr,
    body: JSON.stringify({ events: [ev1, ev2, ev3, ev4] })
  });
  expect(ingestRes.status).toBe(202);

  return { server, engine, url: addr.url, tenant, catA, catB, repo };
}

afterEach(async () => {
  while (activeBrowsers.length > 0) {
    const b = activeBrowsers.pop()!;
    try {
      b.ws?.close();
    } catch {
      // ignore
    }
    try {
      if (b.proc.exitCode === null && b.proc.signalCode === null) {
        const exited = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          b.proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        b.proc.kill('SIGKILL');
        await exited;
      }
    } catch {
      // ignore
    }
  }
  while (activeProxies.length > 0) {
    await activeProxies.pop()!.close();
  }
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (activeMockServers.length > 0) {
    const srv = activeMockServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const chromeAvailable = Boolean(findChromiumBinary());
const describeBrowser = chromeAvailable || process.env.CI === 'true' ? describe : describe.skip;

describeBrowser('Real Headless Chromium Browser E2E — Category Maintenance, Move Stream, Splunk History & Subtasks', () => {
  it('executes full interactive category CRUD, row + Inspector round-trip move-stream, non-empty archive reassignment, Splunk history, and subtasks with zero errors or REST read-polling', async () => {
    const { url, catA, catB, repo } = await seedLiveBridge();
    const browser = await MinimalCdpClient.launch(url);

    // 1. Wait for SSE hydration and initial DOM render
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]') !== null`,
      10_000,
      'stream row hydrated over SSE'
    );

    // Verify stream starts inside catA band
    const initialBandId = await browser.eval<string | null>(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]')?.closest('.group-band')?.dataset.groupId || null`
    );
    expect(initialBandId).toBe(catA.groupId);

    // 2. Splunk History Time Range: defaults to Last 1 minute (-1m), expands to All time over SSE, resets back
    const defaultLabel = await browser.eval<string>(`document.getElementById('time-range-label')?.textContent?.trim()`);
    expect(defaultLabel).toContain('Last 1 minute');

    await browser.eval(`document.getElementById('time-range-btn').click()`);
    await browser.waitForCondition(`!document.getElementById('time-range-popover').hidden`, 5000, 'time range popover');
    await browser.eval(`document.querySelector('.tr-preset-item[data-preset-id="all"]').click()`);
    await browser.waitForCondition(
      `document.getElementById('time-range-label').textContent.includes('All time')`,
      5000,
      'All time selected'
    );
    await browser.eval(`document.getElementById('time-range-reset-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('time-range-label').textContent.includes('Last 1 minute')`,
      5000,
      'Reset to Last 1 minute'
    );

    // 3. Category Create (+) & Rename (✎) glyphs
    await browser.eval(`document.getElementById('dash-add-category-btn').click()`);
    await browser.waitForCondition(
      `document.querySelector('.cat-inline-form[data-cat-form-mode="create"] input[name="name"]') !== null`,
      5000,
      'create category form'
    );
    await browser.eval(`(() => {
      const f = document.querySelector('.cat-inline-form[data-cat-form-mode="create"]');
      const n = f.querySelector('input[name="name"]');
      n.value = 'Gamma QA';
      n.dispatchEvent(new Event('input', { bubbles: true }));
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('.group-band .group-name')).some(el => el.textContent.trim() === 'Gamma QA')`,
      8000,
      'Gamma QA category rendered over SSE'
    );

    // Rename Gamma QA -> Gamma Verified via inline edit glyph
    await browser.eval(`(() => {
      const band = Array.from(document.querySelectorAll('.group-band')).find(
        b => b.querySelector('.group-name')?.textContent.trim() === 'Gamma QA'
      );
      band.querySelector('button[aria-label^="Edit category"]').click();
    })()`);
    await browser.waitForCondition(
      `(() => {
        const f = document.querySelector('.group-band .cat-inline-form[data-cat-form-mode="edit"]');
        const n = f?.querySelector('input[name="name"]');
        const btn = f?.querySelector('button[type="submit"]');
        return n?.value === 'Gamma QA' && Boolean(btn) && !btn.disabled;
      })()`,
      5000,
      'edit category form'
    );
    await browser.eval(`(() => {
      const f = document.querySelector('.group-band .cat-inline-form[data-cat-form-mode="edit"]');
      const n = f.querySelector('input[name="name"]');
      n.value = 'Gamma Verified';
      n.dispatchEvent(new Event('input', { bubbles: true }));
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('.group-band .group-name')).some(el => el.textContent.trim() === 'Gamma Verified')`,
      8000,
      'Gamma Verified rename rendered'
    );

    // 4. Move Stream via Row ⇄ glyph (catA -> catB)
    await browser.eval(`document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"] [data-ref="moveBtn"]').click()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"] .move-cat-bar select[name="targetGroupId"]') !== null`,
      5000,
      'inline row move bar opened'
    );
    await browser.eval(`(() => {
      const bar = document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"] .move-cat-bar');
      const sel = bar.querySelector('select[name="targetGroupId"]');
      sel.value = '${catB.groupId}';
      bar.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]')?.closest('.group-band')?.dataset.groupId === '${catB.groupId}'`,
      8000,
      'stream DOM moved from catA to catB via row move glyph'
    );
    const toastAfterRowMove = await browser.eval<{ text: string; isErr: boolean }>(`(() => {
      const t = document.getElementById('category-toast');
      return { text: t?.textContent || '', isErr: Boolean(t?.classList.contains('err')) };
    })()`);
    expect(toastAfterRowMove.isErr).toBe(false);
    expect(toastAfterRowMove.text).toContain('Beta Core');

    // 5. Move Stream BACK & FORTH inside Stream Inspector without closing it (catB -> catA -> catB)
    // Regression test for stale stream.groupId closure bug in _buildInspectorShell!
    await browser.eval(`document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"] [data-ref="inspectBtn"]').click()`);
    await browser.waitForCondition(
      `document.getElementById('inspector-drawer').classList.contains('is-open') && document.querySelector('[data-iref="moveSelect"]') !== null`,
      5000,
      'inspector opened with moveSelect'
    );

    // Move catB -> catA via Inspector select
    await browser.eval(`(() => {
      const sel = document.querySelector('[data-iref="moveSelect"]');
      sel.value = '${catA.groupId}';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]')?.closest('.group-band')?.dataset.groupId === '${catA.groupId}'`,
      8000,
      'inspector moved stream back to catA'
    );

    // Immediately move catA -> catB WITHOUT closing Inspector (would fail if stream.groupId closure was stale!)
    await browser.eval(`(() => {
      const sel = document.querySelector('[data-iref="moveSelect"]');
      sel.value = '${catB.groupId}';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]')?.closest('.group-band')?.dataset.groupId === '${catB.groupId}'`,
      8000,
      'inspector moved stream back to catB without stale closure'
    );

    // Verify Subtasks & Subprocesses rendered inside Inspector AND clickable for filtering
    const inspectorTaskCount = await browser.eval<number>(
      `document.querySelectorAll('[data-iref="tasksList"] [data-task-id]').length`
    );
    expect(inspectorTaskCount).toBeGreaterThanOrEqual(2);
    await browser.eval(`document.querySelector('[data-iref="tasksList"] [data-task-id="task-proc-1"]').click()`);
    await browser.waitForCondition(
      `!document.querySelector('[data-iref="clearTaskFilter"]').hidden`,
      5000,
      'task filter active'
    );
    await browser.eval(`document.querySelector('[data-iref="clearTaskFilter"]').click()`);

    // Verify PromptTraceView (PROMPT pill + escaped Input / Inference / Output blocks) rendered in Inspector
    await browser.waitForCondition(
      `document.querySelector('.prompt-trace-pill') !== null && document.querySelector('.prompt-trace-wrap') !== null`,
      5000,
      'prompt trace pill and blocks rendered in Inspector'
    );
    const promptTraceDom = await browser.eval<{
      inputText: string;
      inferenceText: string;
      outputText: string;
      injectedScriptCount: number;
    }>(`(() => ({
      inputText: document.querySelector('.prompt-trace-input .prompt-trace-pre')?.textContent || '',
      inferenceText: document.querySelector('.prompt-trace-inference .prompt-trace-pre')?.textContent || '',
      outputText: document.querySelector('.prompt-trace-output .prompt-trace-pre')?.textContent || '',
      injectedScriptCount: document.querySelectorAll('.prompt-trace-wrap script').length
    }))()`);
    expect(promptTraceDom.inputText).toBe('Verify <script>escaped</script> prompt input rendering');
    expect(promptTraceDom.inferenceText).toContain('Checking prompt trace projection');
    expect(promptTraceDom.outputText).toContain('All three prompt trace blocks rendered safely.');
    expect(promptTraceDom.injectedScriptCount).toBe(0);

    await browser.eval(`document.getElementById('inspector-close-btn').click()`);

    // 6. Archive non-empty category catB with inline stream reassignment back to catA
    await browser.eval(`(() => {
      const band = document.querySelector('.group-band[data-group-id="${catB.groupId}"]');
      band.querySelector('button[aria-label^="Archive category"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.group-band[data-group-id="${catB.groupId}"] .cat-archive-confirm select[name="reassignGroupId"]') !== null`,
      5000,
      'archive confirm bar with reassignment opened'
    );
    await browser.eval(`(() => {
      const bar = document.querySelector('.group-band[data-group-id="${catB.groupId}"] .cat-archive-confirm');
      bar.querySelector('select[name="reassignGroupId"]').value = '${catA.groupId}';
      bar.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.group-band[data-group-id="${catB.groupId}"]') === null && document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]')?.closest('.group-band')?.dataset.groupId === '${catA.groupId}'`,
      8000,
      'catB archived and stream reassigned cleanly to catA'
    );

    // 7. Verify zero console errors, zero uncaught exceptions, zero HTTP >= 400, zero REST read-polling!
    expect(browser.consoleErrors).toEqual([]);
    expect(browser.pageErrors).toEqual([]);
    const failedHttp = browser.networkRequests.filter(
      (r) => typeof r.status === 'number' && r.status >= 400 && !r.url.endsWith('/favicon.ico')
    );
    expect(failedHttp).toEqual([]);
    const forbiddenReads = browser.networkRequests.filter(
      (r) =>
        r.method === 'GET' &&
        /\/api\/v1\/(aggregations|repos|events|tenants|groups|principals)/.test(r.url)
    );
    expect(forbiddenReads).toEqual([]);
  }, 40_000);

  it('moves streams cleanly end-to-end through BridgeViewerWebProxy (--web proxy mode)', async () => {
    const { url, catA, catB, repo } = await seedLiveBridge();
    const proxy = new BridgeViewerWebProxy({
      targetBridgeUrl: url,
      listenHost: '127.0.0.1',
      listenPort: 0,
      token: 'e2e-admin-tok'
    });
    activeProxies.push(proxy);
    const proxyAddr = await proxy.listen();

    const browser = await MinimalCdpClient.launch(proxyAddr.url);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]')?.closest('.group-band')?.dataset.groupId === '${catA.groupId}'`,
      10_000,
      'proxy hydrated stream in catA'
    );

    await browser.eval(`document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"] [data-ref="moveBtn"]').click()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"] .move-cat-bar select[name="targetGroupId"]') !== null`,
      5000,
      'proxy move bar opened'
    );
    await browser.eval(`(() => {
      const bar = document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"] .move-cat-bar');
      bar.querySelector('select[name="targetGroupId"]').value = '${catB.groupId}';
      bar.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]')?.closest('.group-band')?.dataset.groupId === '${catB.groupId}'`,
      8000,
      'proxy moved stream to catB'
    );

    expect(browser.consoleErrors).toEqual([]);
    expect(browser.pageErrors).toEqual([]);
    const failedHttp = browser.networkRequests.filter(
      (r) => typeof r.status === 'number' && r.status >= 400 && !r.url.endsWith('/favicon.ico')
    );
    expect(failedHttp).toEqual([]);
  }, 30_000);

  it('completes full browser Google OAuth sign-in as admin onimurasame@gmail.com without any Bearer token, persists across reload, mints CLI token, and signs out cleanly', async () => {
    // 1. Spin up a real local mock Google OAuth 2.0 / OIDC + RSA-2048 JWKS provider
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const kid = 'e2e-google-kid-1';
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid, use: 'sig', alg: 'RS256' };
    const issued = new Map<string, { clientId: string; redirectUri: string; nonce: string; codeChallenge: string }>();

    const mockOidc = http.createServer((req, res) => {
      void (async () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'GET' && u.pathname === '/jwks') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ keys: [jwk] }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/authorize') {
          const code = `e2e_code_${crypto.randomBytes(10).toString('base64url')}`;
          issued.set(code, {
            clientId: u.searchParams.get('client_id') ?? '',
            redirectUri: u.searchParams.get('redirect_uri') ?? '',
            nonce: u.searchParams.get('nonce') ?? '',
            codeChallenge: u.searchParams.get('code_challenge') ?? ''
          });
          const cb = new URL(u.searchParams.get('redirect_uri')!);
          cb.searchParams.set('code', code);
          cb.searchParams.set('state', u.searchParams.get('state') ?? '');
          res.statusCode = 302;
          res.setHeader('Location', cb.toString());
          res.end();
          return;
        }
        if (req.method === 'POST' && u.pathname === '/token') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          const rec = issued.get(params.get('code') ?? '');
          if (!rec) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const challenge = crypto
            .createHash('sha256')
            .update(params.get('code_verifier') ?? '', 'ascii')
            .digest('base64url');
          if (challenge !== rec.codeChallenge) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const nowSec = Math.floor(Date.now() / 1000);
          const hB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
          const pB64 = Buffer.from(
            JSON.stringify({
              iss: 'https://accounts.google.com',
              aud: rec.clientId,
              azp: rec.clientId,
              sub: 'google-e2e-onimurasame',
              email: 'onimurasame@gmail.com',
              email_verified: true,
              name: 'Onimurasame',
              nonce: rec.nonce,
              iat: nowSec - 5,
              exp: nowSec + 3600
            })
          ).toString('base64url');
          const sig = crypto.sign('RSA-SHA256', Buffer.from(`${hB64}.${pB64}`, 'ascii'), privateKey).toString('base64url');
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ access_token: 'ya29.e2e', token_type: 'Bearer', id_token: `${hB64}.${pB64}.${sig}` }));
          return;
        }
        res.statusCode = 404;
        res.end();
      })();
    });
    activeMockServers.push(mockOidc);
    await new Promise<void>((resolve) => mockOidc.listen(0, '127.0.0.1', () => resolve()));
    const mockUrl = `http://127.0.0.1:${(mockOidc.address() as AddressInfo).port}`;

    // 2. Start Bridge in production auth mode (allowDevHeaderAuth: false) with Google OAuth enabled (default admin onimurasame@gmail.com)
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-e2e-oauth-'));
    tempDirs.push(dataDir);
    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        adminToken: 'seed-only-token',
        allowDevHeaderAuth: false,
        googleOAuth: {
          clientId: 'e2e-client.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-e2e_client_secret_1234567890',
          authorizationEndpoint: `${mockUrl}/authorize`,
          tokenEndpoint: `${mockUrl}/token`,
          jwksEndpoint: `${mockUrl}/jwks`
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // Seed one tenant + category + repo so we verify live SSE hydration post-login
    const seedHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer seed-only-token' };
    const ten = ((await (
      await fetch(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: seedHdr,
        body: JSON.stringify({ slug: 'oauth-org', name: 'OAuth Org' })
      })
    ).json()) as { tenant: { tenantId: string } }).tenant;
    const grp = ((await (
      await fetch(`${url}/api/v1/tenants/${ten.tenantId}/groups`, {
        method: 'POST',
        headers: seedHdr,
        body: JSON.stringify({ slug: 'core-ops', name: 'Core Ops' })
      })
    ).json()) as { group: { groupId: string } }).group;
    const repo = ((await (
      await fetch(`${url}/api/v1/groups/${grp.groupId}/repos`, {
        method: 'POST',
        headers: seedHdr,
        body: JSON.stringify({ slug: 'bridge-svc', name: 'bridge-svc' })
      })
    ).json()) as { repo: { repoId: string } }).repo;

    // 3. Open bridge-main-viewer unauthenticated -> Sign in with Google prompt appears
    const browser = await MinimalCdpClient.launch(url);
    await browser.waitForCondition(
      `document.getElementById('auth-required-banner')?.hidden === false && document.getElementById('auth-banner-google-btn')?.hidden === false`,
      10_000,
      'Google Sign-In banner visible when unauthenticated'
    );

    // 4. Click "Sign in with Google" -> completes full browser redirect flow and hydrates LIVE SSE!
    await browser.eval(`document.getElementById('auth-banner-google-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('auth-user-chip')?.hidden === false && document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]') !== null`,
      12_000,
      'signed in via Google OAuth and hydrated live stream over SSE'
    );

    const signedInInfo = await browser.eval<{
      label: string;
      adminVisible: boolean;
      bannerHidden: boolean;
      sseState: string;
      storedToken: string | null;
    }>(`(() => ({
      label: document.getElementById('auth-user-label')?.textContent?.trim() || '',
      adminVisible: document.getElementById('auth-admin-pill')?.hidden === false,
      bannerHidden: document.getElementById('auth-required-banner')?.hidden === true,
      sseState: document.getElementById('sse-state-label')?.textContent?.trim() || '',
      storedToken: sessionStorage.getItem('n1b_token')
    }))()`);
    expect(signedInInfo.label).toBe('onimurasame@gmail.com');
    expect(signedInInfo.adminVisible).toBe(true);
    expect(signedInInfo.bannerHidden).toBe(true);
    expect(signedInInfo.sseState).toBe('LIVE');
    expect(signedInInfo.storedToken).toBeNull(); // Zero Bearer token needed!

    // 5. Execute an Admin write mutation authenticated purely via HttpOnly OAuth cookie
    await browser.eval(`document.getElementById('dash-add-category-btn').click()`);
    await browser.waitForCondition(
      `document.querySelector('.cat-inline-form[data-cat-form-mode="create"] input[name="name"]') !== null`,
      5000,
      'admin add category form'
    );
    await browser.eval(`(() => {
      const f = document.querySelector('.cat-inline-form[data-cat-form-mode="create"]');
      const n = f.querySelector('input[name="name"]');
      n.value = 'OAuth Verified';
      n.dispatchEvent(new Event('input', { bubbles: true }));
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('.group-band .group-name')).some(el => el.textContent.trim() === 'OAuth Verified')`,
      8000,
      'admin category created via Google OAuth session cookie'
    );

    // 6. Open Account modal and mint a CLI API token directly from the Google OAuth session
    await browser.eval(`document.getElementById('auth-user-chip-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('token-dialog')?.open === true && document.getElementById('modal-oauth-signedin')?.hidden === false`,
      5000,
      'account modal opened with Google OAuth identity'
    );
    await browser.eval(`document.getElementById('modal-issue-token-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('modal-issued-token-box')?.hidden === false && document.getElementById('modal-issued-token-val')?.textContent?.startsWith('n1b_') === true`,
      5000,
      'CLI API token minted from OAuth session'
    );
    await browser.eval(`document.getElementById('token-dialog').close()`);

    // 7. Reload the page -> HttpOnly cookie keeps user signed in automatically!
    await browser.send('Page.reload', {});
    await browser.waitForCondition(
      `document.getElementById('auth-user-chip')?.hidden === false && document.getElementById('auth-user-label')?.textContent?.trim() === 'onimurasame@gmail.com' && document.querySelector('.stream-entry[data-repo-id="${repo.repoId}"]') !== null`,
      10_000,
      'session persisted across full page reload'
    );

    // 8. Sign out -> clears cookie, revokes session, and restores Sign in with Google prompt
    await browser.eval(`document.getElementById('auth-signout-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('auth-user-chip')?.hidden === true && document.getElementById('auth-required-banner')?.hidden === false && document.getElementById('auth-banner-google-btn')?.hidden === false`,
      10_000,
      'signed out cleanly back to Google Sign-In banner'
    );

    expect(browser.pageErrors).toEqual([]);
    const forbiddenReads = browser.networkRequests.filter(
      (r) =>
        r.method === 'GET' &&
        /\/api\/v1\/(aggregations|repos|events|tenants|groups|principals)/.test(r.url)
    );
    expect(forbiddenReads).toEqual([]);
  }, 40_000);

  it('completes Client-ID-only GIS Google login (no clientSecret), Settings Maintenance CRUD (Users/Tenants/Categories), and Persistent Archived stream hiding & restore', async () => {
    // 1. Local mock RSA-2048 JWKS + GIS credential signer (no clientSecret!)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    const kid = 'e2e-gis-key-1';
    const clientId = 'gis-e2e-client.apps.googleusercontent.com';

    const signGisJwt = (nonce: string) => {
      const now = Math.floor(Date.now() / 1000);
      const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
      const pay = Buffer.from(
        JSON.stringify({
          iss: 'https://accounts.google.com',
          aud: clientId,
          azp: clientId,
          sub: 'gis-sub-onimurasame',
          email: 'onimurasame@gmail.com',
          email_verified: true,
          name: 'Oni Murasame',
          ...(nonce ? { nonce } : {}),
          iat: now,
          exp: now + 3600
        })
      ).toString('base64url');
      const sig = crypto.sign('RSA-SHA256', Buffer.from(`${hdr}.${pay}`, 'ascii'), privateKey).toString('base64url');
      return `${hdr}.${pay}.${sig}`;
    };

    const mockJwks = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/jwks') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] }));
        return;
      }
      if (u.pathname === '/sign-gis') {
        res.statusCode = 200;
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ credential: signGisJwt(u.searchParams.get('nonce') ?? '') }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    activeMockServers.push(mockJwks);
    await new Promise<void>((resolve) => mockJwks.listen(0, '127.0.0.1', () => resolve()));
    const mockUrl = `http://127.0.0.1:${(mockJwks.address() as AddressInfo).port}`;

    // 2. Start Bridge in simplest Client-ID-only GIS mode (NO clientSecret!)
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-e2e-gis-'));
    tempDirs.push(dataDir);
    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        adminToken: 'seed-gis-token',
        allowDevHeaderAuth: false,
        googleOAuth: {
          clientId,
          jwksEndpoint: `${mockUrl}/jwks`
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // Seed one tenant + active category + two streams
    const seedHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer seed-gis-token' };
    const ten = ((await (
      await fetch(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: seedHdr,
        body: JSON.stringify({ slug: 'studio-hq', name: 'Studio HQ' })
      })
    ).json()) as { tenant: { tenantId: string } }).tenant;
    const grp = ((await (
      await fetch(`${url}/api/v1/tenants/${ten.tenantId}/groups`, {
        method: 'POST',
        headers: seedHdr,
        body: JSON.stringify({ slug: 'active-apps', name: 'Active Apps' })
      })
    ).json()) as { group: { groupId: string } }).group;
    const repoActive = ((await (
      await fetch(`${url}/api/v1/groups/${grp.groupId}/repos`, {
        method: 'POST',
        headers: seedHdr,
        body: JSON.stringify({ slug: 'live-api', name: 'live-api' })
      })
    ).json()) as { repo: { repoId: string } }).repo;
    const repoRetire = ((await (
      await fetch(`${url}/api/v1/groups/${grp.groupId}/repos`, {
        method: 'POST',
        headers: seedHdr,
        body: JSON.stringify({ slug: 'legacy-app', name: 'legacy-app' })
      })
    ).json()) as { repo: { repoId: string } }).repo;

    // 3. Inject offline mock Google Identity Services SDK before page load
    const gisMockInitScript = `
      window.__mockGisConfig = null;
      window.google = {
        accounts: {
          id: {
            initialize(cfg) {
              window.__mockGisConfig = cfg;
            },
            renderButton(el) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'mock-gis-btn';
              btn.textContent = 'Sign in with Google (GIS)';
              btn.addEventListener('click', async () => {
                const nonce = window.__mockGisConfig?.nonce || '';
                const r = await fetch(${JSON.stringify(mockUrl)} + '/sign-gis?nonce=' + encodeURIComponent(nonce));
                const data = await r.json();
                window.__mockGisConfig?.callback?.({ credential: data.credential });
              });
              el.appendChild(btn);
            },
            prompt() {}
          }
        }
      };
    `;

    const browser = await MinimalCdpClient.launch(url, gisMockInitScript);

    // Unauthenticated GIS banner renders the Google Sign-In button inside #gis-banner-btn-slot
    await browser.waitForCondition(
      `document.querySelector('#gis-banner-btn-slot .mock-gis-btn') !== null`,
      10_000,
      'GIS button rendered in auth banner'
    );

    // Click GIS button -> posts RS256 ID token to /api/v1/auth/google/id-token -> LIVE SSE as Admin!
    await browser.eval(`document.querySelector('#gis-banner-btn-slot .mock-gis-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('auth-user-chip')?.hidden === false && document.getElementById('settings-btn')?.hidden === false && document.querySelector('.stream-entry[data-repo-id="${repoRetire.repoId}"]') !== null`,
      12_000,
      'signed in via Client-ID-only GIS as admin and hydrated streams'
    );

    // 4. Open Settings -> Maintenance and test Users CRUD (Add -> Edit -> Delete)
    await browser.eval(`document.getElementById('settings-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('settings-dialog')?.open === true && document.getElementById('settings-add-user-form') !== null`,
      5000,
      'Settings Maintenance modal opened on Users tab'
    );

    // Add user Alice Dev
    await browser.eval(`(() => {
      const f = document.getElementById('settings-add-user-form');
      f.querySelector('input[name="displayName"]').value = 'Alice Dev';
      f.querySelector('input[name="email"]').value = 'alice@example.com';
      f.querySelector('input[name="isAdmin"]').checked = true;
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.settings-row[data-principal-id="user:alice@example.com"]') !== null`,
      8000,
      'Alice Dev added live via SSE in Settings -> Users'
    );

    // Edit Alice Dev -> Alice Lead
    await browser.eval(`document.querySelector('.settings-row[data-principal-id="user:alice@example.com"] [data-edit-btn]').click()`);
    await browser.waitForCondition(
      `document.querySelector('form[data-edit-user="user:alice@example.com"]') !== null`,
      5000,
      'Alice inline edit form open'
    );
    await browser.eval(`(() => {
      const f = document.querySelector('form[data-edit-user="user:alice@example.com"]');
      f.querySelector('input[name="displayName"]').value = 'Alice Lead';
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.settings-row[data-principal-id="user:alice@example.com"]')?.textContent?.includes('Alice Lead') === true`,
      8000,
      'Alice updated live to Alice Lead'
    );

    // Delete Alice Lead
    await browser.eval(`document.querySelector('.settings-row[data-principal-id="user:alice@example.com"] [data-delete-btn]').click()`);
    await browser.waitForCondition(
      `document.querySelector('.settings-row[data-principal-id="user:alice@example.com"]') === null`,
      8000,
      'Alice deleted live from Settings -> Users'
    );

    // 5. Settings -> Tenants tab CRUD (Add -> Edit -> verify persistent Archived category -> Delete)
    await browser.eval(`document.getElementById('settings-tab-tenants').click()`);
    await browser.waitForCondition(
      `document.getElementById('settings-add-tenant-form') !== null`,
      5000,
      'Settings Tenants tab active'
    );
    await browser.eval(`(() => {
      const f = document.getElementById('settings-add-tenant-form');
      const n = f.querySelector('input[name="name"]');
      n.value = 'Ops Hub';
      n.dispatchEvent(new Event('input', { bubbles: true }));
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('#settings-tenants-list .settings-row')).some(r => r.textContent.includes('Ops Hub'))`,
      8000,
      'Ops Hub tenant created live'
    );
    await browser.eval(`(() => {
      const row = Array.from(document.querySelectorAll('#settings-tenants-list .settings-row')).find(r => r.textContent.includes('Ops Hub'));
      row.querySelector('[data-edit-btn]').click();
    })()`);
    await browser.waitForCondition(`document.querySelector('form[data-edit-tenant]') !== null`, 5000, 'Tenant inline edit open');
    await browser.eval(`(() => {
      const f = document.querySelector('form[data-edit-tenant]');
      f.querySelector('input[name="name"]').value = 'Ops Hub Pro';
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('#settings-tenants-list .settings-row')).some(r => r.textContent.includes('Ops Hub Pro'))`,
      8000,
      'Tenant updated live to Ops Hub Pro'
    );

    // 6. Settings -> Categories tab: verify persistent Archived has NO delete button, and Add/Edit/Delete a custom category
    await browser.eval(`document.getElementById('settings-tab-categories').click()`);
    await browser.waitForCondition(
      `document.getElementById('settings-add-category-form') !== null`,
      5000,
      'Settings Categories tab active'
    );

    const archivedProtection = await browser.eval<{
      archivedRowsCount: number;
      anyDeleteOnArchived: boolean;
      anyEditOnArchived: boolean;
    }>(`(() => {
      const rows = Array.from(document.querySelectorAll('#settings-categories-list .settings-row.is-system-archived'));
      return {
        archivedRowsCount: rows.length,
        anyDeleteOnArchived: rows.some(r => r.querySelector('[data-delete-btn]') !== null),
        anyEditOnArchived: rows.some(r => r.querySelector('[data-edit-btn]') !== null)
      };
    })()`);
    expect(archivedProtection.archivedRowsCount).toBe(2); // Studio HQ + Ops Hub Pro each have persistent Archived
    expect(archivedProtection.anyDeleteOnArchived).toBe(false);
    expect(archivedProtection.anyEditOnArchived).toBe(false);

    // Add -> Edit -> Delete a custom category in Settings -> Categories
    await browser.eval(`(() => {
      const f = document.getElementById('settings-add-category-form');
      const n = f.querySelector('input[name="name"]');
      n.value = 'Temp Services';
      n.dispatchEvent(new Event('input', { bubbles: true }));
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('#settings-categories-list .settings-row')).some(r => r.textContent.includes('Temp Services'))`,
      8000,
      'Temp Services category added'
    );
    await browser.eval(`(() => {
      const row = Array.from(document.querySelectorAll('#settings-categories-list .settings-row')).find(r => r.textContent.includes('Temp Services'));
      row.querySelector('[data-edit-btn]').click();
    })()`);
    await browser.waitForCondition(`document.querySelector('form[data-edit-category]') !== null`, 5000, 'Category inline edit open');
    await browser.eval(`(() => {
      const f = document.querySelector('form[data-edit-category]');
      f.querySelector('input[name="name"]').value = 'Temp Renamed';
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('#settings-categories-list .settings-row')).some(r => r.textContent.includes('Temp Renamed'))`,
      8000,
      'Category renamed live'
    );
    await browser.eval(`(() => {
      const row = Array.from(document.querySelectorAll('#settings-categories-list .settings-row')).find(r => r.textContent.includes('Temp Renamed'));
      row.querySelector('[data-delete-btn]').click();
    })()`);
    await browser.waitForCondition(
      `!Array.from(document.querySelectorAll('#settings-categories-list .settings-row')).some(r => r.textContent.includes('Temp Renamed'))`,
      8000,
      'Category deleted live'
    );

    // Delete Ops Hub Pro tenant cleanly from Settings -> Tenants
    await browser.eval(`document.getElementById('settings-tab-tenants').click()`);
    await browser.waitForCondition(`document.getElementById('settings-tenants-list') !== null`, 5000, 'Back on Tenants tab');
    await browser.eval(`(() => {
      const row = Array.from(document.querySelectorAll('#settings-tenants-list .settings-row')).find(r => r.textContent.includes('Ops Hub Pro'));
      row.querySelector('[data-delete-btn]').click();
    })()`);
    await browser.waitForCondition(
      `!Array.from(document.querySelectorAll('#settings-tenants-list .settings-row')).some(r => r.textContent.includes('Ops Hub Pro'))`,
      8000,
      'Ops Hub Pro tenant deleted live'
    );

    // Close Settings dialog
    await browser.eval(`document.getElementById('settings-close-btn').click()`);
    await browser.waitForCondition(`document.getElementById('settings-dialog')?.open === false`, 3000, 'Settings dialog closed');

    // 7. Persistent 'Archived' Category workflow: Archive legacy-app -> hides from active dashboard -> toggle Archived (1) -> Restore!
    await browser.eval(
      `document.querySelector('.stream-entry[data-repo-id="${repoRetire.repoId}"] [data-ref="archiveBtn"]').click()`
    );
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repoRetire.repoId}"]') === null && document.getElementById('archived-count-badge')?.textContent?.trim() === '1' && document.querySelector('.stream-entry[data-repo-id="${repoActive.repoId}"]') !== null`,
      8000,
      'legacy-app hidden in persistent Archived category and Archived badge incremented to 1'
    );

    // Toggle Archived (1) pill -> reveals persistent Archived band containing legacy-app
    await browser.eval(`document.getElementById('toggle-archived-btn').click()`);
    await browser.waitForCondition(
      `document.querySelector('.group-band.is-system-archived') !== null && document.querySelector('.group-band.is-system-archived .stream-entry[data-repo-id="${repoRetire.repoId}"]') !== null`,
      5000,
      'persistent Archived category band and hidden legacy-app revealed'
    );

    // Restore legacy-app back to Active Apps via Move/Restore glyph
    await browser.eval(
      `document.querySelector('.stream-entry[data-repo-id="${repoRetire.repoId}"] [data-ref="moveBtn"]').click()`
    );
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${repoRetire.repoId}"] .move-cat-bar') !== null`,
      5000,
      'Restore bar opened on archived stream'
    );
    await browser.eval(`(() => {
      const form = document.querySelector('.stream-entry[data-repo-id="${repoRetire.repoId}"] .move-cat-bar');
      form.querySelector('select[name="targetGroupId"]').value = '${grp.groupId}';
      form.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.getElementById('archived-count-badge')?.textContent?.trim() === '0' && document.querySelector('.group-band:not(.is-system-archived) .stream-entry[data-repo-id="${repoRetire.repoId}"]') !== null`,
      8000,
      'legacy-app restored back to Active Apps category'
    );

    expect(browser.pageErrors).toEqual([]);
    const forbiddenReads = browser.networkRequests.filter(
      (r) =>
        r.method === 'GET' &&
        /\/api\/v1\/(aggregations|repos|events|tenants|groups|principals|users)/.test(r.url)
    );
    expect(forbiddenReads).toEqual([]);
  }, 45_000);

  it('completes zero-cloud Local Admin first-time setup, real WebCrypto ECDSA P-256 1-click Device Key login, Portable Key File login, Settings Device Keys & User password management, and revocation', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-e2e-local-auth-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir });
    const server = new BridgeHttpServer({
      engine,
      port: 0,
      auth: {
        allowDevHeaderAuth: false
        // Zero Google OAuth, zero adminToken — 100% local on your machine!
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // Capture the downloaded .n1b-device-key.json blob text in Chromium so we can feed it right back into the Key File picker!
    const captureDownloadInitScript = `
      window.__capturedKeyFileText = null;
      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        if (blob && typeof blob.text === 'function') {
          blob.text().then((t) => { window.__capturedKeyFileText = t; });
        }
        return origCreateObjectURL(blob);
      };
    `;

    const browser = await MinimalCdpClient.launch(url, captureDownloadInitScript);

    // 1. Fresh Bridge opens with First-Time Local Setup banner (zero Google buttons!)
    await browser.waitForCondition(
      `document.getElementById('auth-required-banner')?.hidden === false && document.getElementById('auth-banner-local-btn')?.hidden === false && document.getElementById('auth-banner-google-btn')?.hidden === true`,
      10_000,
      'Local auth first-time setup banner visible'
    );

    // Click "Create Admin Password" -> opens #token-dialog on First-Time Local Admin Setup
    await browser.eval(`document.getElementById('auth-banner-local-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('token-dialog')?.open === true && document.getElementById('modal-local-setup')?.hidden === false`,
      5000,
      'First-time local admin setup form visible'
    );

    // Verify pre-filled default admin email onimurasame@gmail.com and checked "Save Device Security Key"
    const setupDefaults = await browser.eval<{ email: string; saveChecked: boolean }>(`({
      email: document.getElementById('local-setup-email')?.value || '',
      saveChecked: Boolean(document.getElementById('local-setup-save-device')?.checked)
    })`);
    expect(setupDefaults.email).toBe('onimurasame@gmail.com');
    expect(setupDefaults.saveChecked).toBe(true);

    // Submit First-Time Admin Setup with real WebCrypto ECDSA P-256 key stored in IndexedDB!
    await browser.eval(`(() => {
      document.getElementById('local-setup-password').value = 'LocalAdminSecret!2026';
      document.getElementById('local-setup-confirm').value = 'LocalAdminSecret!2026';
      document.getElementById('local-setup-submit-btn').click();
    })()`);

    await browser.waitForCondition(
      `document.getElementById('sse-state-label')?.textContent?.trim() === 'LIVE' && document.getElementById('auth-user-chip')?.hidden === false && document.getElementById('auth-user-label')?.textContent?.trim() === 'onimurasame@gmail.com' && document.getElementById('auth-admin-pill')?.hidden === false`,
      12_000,
      'Signed in via Local Admin Setup and SSE LIVE'
    );

    // 2. Open Settings -> Device Keys tab -> verify non-extractable ECDSA-P256 THIS DEVICE key is hydrated via SSE!
    await browser.eval(`document.getElementById('settings-btn').click()`);
    await browser.waitForCondition(`document.getElementById('settings-dialog')?.open === true`, 5000, 'Settings dialog opened');
    await browser.eval(`document.getElementById('settings-tab-devices').click()`);
    await browser.waitForCondition(
      `document.querySelector('#settings-devices-list .settings-row')?.textContent?.includes('THIS DEVICE') === true && document.querySelector('#settings-devices-list .settings-row')?.textContent?.includes('ECDSA-P256') === true`,
      8000,
      'ECDSA-P256 THIS DEVICE key hydrated live via SSE'
    );

    // 3. Generate a Portable Key File (.n1b-device-key.json) from Settings -> Device Keys
    await browser.eval(`(() => {
      const f = document.getElementById('settings-generate-keyfile-form');
      f.querySelector('input[name="deviceName"]').value = 'USB Backup Key';
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `typeof window.__capturedKeyFileText === 'string' && window.__capturedKeyFileText.includes('n1b_dkey_') && document.getElementById('settings-count-devices')?.textContent?.trim() === '2'`,
      8000,
      'Portable Key File generated, downloaded, and rendered live over SSE'
    );

    // 4. Switch to Settings -> Users tab and add a member user with a local password
    await browser.eval(`document.getElementById('settings-tab-users').click()`);
    await browser.waitForCondition(`document.getElementById('settings-add-user-form') !== null`, 5000, 'Users tab open');
    await browser.eval(`(() => {
      const f = document.getElementById('settings-add-user-form');
      f.querySelector('input[name="displayName"]').value = 'Bob Local';
      f.querySelector('input[name="email"]').value = 'bob@example.com';
      f.querySelector('input[name="password"]').value = 'BobLocalPass#99';
      f.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.settings-row[data-principal-id="user:bob@example.com"] .settings-pwd-pill') !== null`,
      8000,
      'Bob Local added with PWD badge over SSE'
    );

    // Close Settings and Sign Out
    await browser.eval(`document.getElementById('settings-close-btn').click()`);
    await browser.waitForCondition(`document.getElementById('settings-dialog')?.open === false`, 3000, 'Settings closed');
    await browser.eval(`document.getElementById('auth-signout-btn').click()`);

    // 5. After sign-out, banner immediately shows 1-Click Device Key Sign In button!
    await browser.waitForCondition(
      `document.getElementById('auth-required-banner')?.hidden === false && document.getElementById('auth-banner-device-btn')?.hidden === false`,
      10_000,
      '1-Click Device Key Sign In button visible on banner after sign-out'
    );

    // Click 1-Click Device Key Sign In -> real WebCrypto ECDSA P-256 challenge-response -> LIVE SSE with 1 click!
    await browser.eval(`document.getElementById('auth-banner-device-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('sse-state-label')?.textContent?.trim() === 'LIVE' && document.getElementById('auth-user-label')?.textContent?.trim() === 'onimurasame@gmail.com' && document.getElementById('auth-admin-pill')?.hidden === false`,
      12_000,
      'Signed back in with 1-click Device Security Key!'
    );

    // 6. Revoke THIS DEVICE key in Settings -> Device Keys, sign out, verify 1-click button disappears
    await browser.eval(`document.getElementById('settings-btn').click()`);
    await browser.waitForCondition(`document.getElementById('settings-dialog')?.open === true`, 5000, 'Settings reopened');
    await browser.eval(`document.getElementById('settings-tab-devices').click()`);
    await browser.waitForCondition(
      `Array.from(document.querySelectorAll('#settings-devices-list .settings-row')).some(r => r.textContent.includes('THIS DEVICE'))`,
      5000,
      'THIS DEVICE key visible in Settings'
    );
    await browser.eval(`(() => {
      const row = Array.from(document.querySelectorAll('#settings-devices-list .settings-row')).find(r => r.textContent.includes('THIS DEVICE'));
      row.querySelector('[data-revoke-device-btn]').click();
    })()`);
    await browser.waitForCondition(
      `document.getElementById('settings-count-devices')?.textContent?.trim() === '1'`,
      8000,
      'THIS DEVICE key revoked live over SSE'
    );

    await browser.eval(`document.getElementById('settings-close-btn').click()`);
    await browser.eval(`document.getElementById('auth-signout-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('auth-required-banner')?.hidden === false && document.getElementById('auth-banner-device-btn')?.hidden === true`,
      10_000,
      '1-click device button hidden after revoking key'
    );

    // 7. Sign in as Bob Local via Email + Password!
    await browser.eval(`document.getElementById('auth-banner-local-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('token-dialog')?.open === true && document.getElementById('modal-local-login')?.hidden === false`,
      5000,
      'Local Email+Password login form visible'
    );
    await browser.eval(`(() => {
      document.getElementById('local-login-email').value = 'bob@example.com';
      document.getElementById('local-login-password').value = 'BobLocalPass#99';
      document.getElementById('local-login-save-device').checked = false;
      document.getElementById('local-login-submit-btn').click();
    })()`);
    await browser.waitForCondition(
      `document.getElementById('sse-state-label')?.textContent?.trim() === 'LIVE' && document.getElementById('auth-user-label')?.textContent?.trim() === 'bob@example.com' && document.getElementById('auth-admin-pill')?.hidden === true`,
      12_000,
      'Bob Local signed in via Email+Password as non-admin member'
    );

    // 8. Sign out and sign back in as Admin using the downloaded Portable Key File (.n1b-device-key.json)!
    await browser.eval(`document.getElementById('auth-signout-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('auth-required-banner')?.hidden === false`,
      10_000,
      'Signed out Bob'
    );
    await browser.eval(`document.getElementById('auth-banner-local-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('token-dialog')?.open === true && document.getElementById('device-key-file-input') !== null`,
      5000,
      'Key file input available'
    );
    await browser.eval(`(() => {
      const input = document.getElementById('device-key-file-input');
      const dt = new DataTransfer();
      dt.items.add(new File([window.__capturedKeyFileText], 'usb-backup-key.n1b-device-key.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.waitForCondition(
      `document.getElementById('sse-state-label')?.textContent?.trim() === 'LIVE' && document.getElementById('auth-user-label')?.textContent?.trim() === 'onimurasame@gmail.com' && document.getElementById('auth-admin-pill')?.hidden === false`,
      12_000,
      'Signed in as Admin via Portable Key File (.n1b-device-key.json)!'
    );

    expect(browser.pageErrors).toEqual([]);
    const forbiddenReads = browser.networkRequests.filter(
      (r) =>
        r.method === 'GET' &&
        /\/api\/v1\/(aggregations|repos|events|tenants|groups|principals|users|auth\/device-keys)/.test(r.url)
    );
    expect(forbiddenReads).toEqual([]);
  }, 55_000);

  it('merges duplicate streams and deletes streams end-to-end from matrix rows, Stream Inspector, and BridgeViewerWebProxy with RBAC gating and zero REST read-polling', async () => {
    const { url, tenant, catA, catB } = await seedLiveBridge();
    const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-admin-tok' };

    // Register duplicate Project Survive streams across catA & catB plus two scratch streams
    const regRepo = async (groupId: string, body: Record<string, unknown>) => {
      const r = await fetch(`${url}/api/v1/groups/${groupId}/repos`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify(body)
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { repo: { repoId: string; name: string } }).repo;
    };

    const surviveA = await regRepo(catA.groupId, {
      slug: 'project-survive',
      name: 'Project Survive',
      ownerId: 'user:raul',
      workspaceId: 'ws-e2e-survive'
    });
    const surviveB = await regRepo(catB.groupId, {
      slug: 'project-survive',
      name: 'Project Survive',
      ownerId: 'user:raul'
    });
    const scratchRow = await regRepo(catA.groupId, {
      slug: 'scratch-row',
      name: 'Scratch Row',
      ownerId: 'user:raul'
    });
    const scratchInspector = await regRepo(catB.groupId, {
      slug: 'scratch-inspector',
      name: 'Scratch Inspector',
      ownerId: 'user:raul'
    });

    // Grant user:viewer read-only access on catB to verify RBAC hides merge/delete glyphs
    await fetch(`${url}/api/v1/groups/${catB.groupId}/members/user:viewer`, {
      method: 'PUT',
      headers: hdr,
      body: JSON.stringify({ role: 'reader' })
    });

    const now = Date.now();
    const evShared = makeHashChainedEvent('0'.repeat(64), 1, {
      id: 'e2e-survive-shared',
      timestamp: new Date(now - 30_000).toISOString(),
      type: 'lesson.captured',
      summary: 'Shared survive lesson'
    });
    const evAOnly = makeHashChainedEvent(evShared.hash, 2, {
      id: 'e2e-survive-a-only',
      timestamp: new Date(now - 20_000).toISOString(),
      type: 'git.commit',
      summary: 'Commit unique to surviveA'
    });
    const evBOnly = makeHashChainedEvent(evShared.hash, 2, {
      id: 'e2e-survive-b-only',
      timestamp: new Date(now - 10_000).toISOString(),
      type: 'directive.issued',
      summary: 'Directive unique to surviveB'
    });
    const evScratch = makeHashChainedEvent('0'.repeat(64), 1, {
      id: 'e2e-scratch-insp',
      timestamp: new Date(now - 5_000).toISOString(),
      type: 'fs.modified',
      summary: 'Scratch event merged via Inspector'
    });

    await fetch(`${url}/api/v1/repos/${surviveA.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [evShared, evAOnly] })
    });
    await fetch(`${url}/api/v1/repos/${surviveB.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [evShared, evBOnly] })
    });
    await fetch(`${url}/api/v1/repos/${scratchInspector.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [evScratch] })
    });

    // Launch through BridgeViewerWebProxy to prove proxy forwards POST /merge and DELETE /repos/:id cleanly
    const proxy = new BridgeViewerWebProxy({
      targetBridgeUrl: url,
      listenHost: '127.0.0.1',
      listenPort: 0,
      token: 'e2e-admin-tok'
    });
    activeProxies.push(proxy);
    const proxyAddr = await proxy.listen();

    const browser = await MinimalCdpClient.launch(proxyAddr.url);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${surviveA.repoId}"]') !== null && document.querySelector('.stream-entry[data-repo-id="${surviveB.repoId}"]') !== null && document.querySelector('.stream-entry[data-repo-id="${scratchRow.repoId}"]') !== null && document.querySelector('.stream-entry[data-repo-id="${scratchInspector.repoId}"]') !== null`,
      10_000,
      'duplicate and scratch streams hydrated over SSE'
    );

    // 1. Row Merge: merge surviveA -> surviveB (same-name duplicate must be prioritized as first option!)
    await browser.eval(
      `document.querySelector('.stream-entry[data-repo-id="${surviveA.repoId}"] [data-ref="mergeBtn"]').click()`
    );
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${surviveA.repoId}"] .merge-stream-bar select[name="targetRepoId"]') !== null`,
      5000,
      'inline row merge bar opened'
    );
    const firstMergeOpt = await browser.eval<string>(
      `document.querySelector('.stream-entry[data-repo-id="${surviveA.repoId}"] .merge-stream-bar select[name="targetRepoId"]')?.value || ''`
    );
    expect(firstMergeOpt).toBe(surviveB.repoId);

    await browser.eval(`(() => {
      const bar = document.querySelector('.stream-entry[data-repo-id="${surviveA.repoId}"] .merge-stream-bar');
      bar.querySelector('button[type="submit"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${surviveA.repoId}"]') === null && document.querySelector('.stream-entry[data-repo-id="${surviveB.repoId}"]') !== null`,
      8000,
      'surviveA merged into surviveB and removed over SSE'
    );
    const mergeToast = await browser.eval<{ text: string; isErr: boolean }>(`(() => {
      const t = document.getElementById('category-toast');
      return { text: t?.textContent || '', isErr: Boolean(t?.classList.contains('err')) };
    })()`);
    expect(mergeToast.isErr).toBe(false);
    expect(mergeToast.text).toContain('Merged Project Survive → Project Survive');
    expect(mergeToast.text).toContain('+1 ev');
    expect(mergeToast.text).toContain('1 dup skipped');

    // 2. Row Delete: delete scratchRow via inline row confirmation
    await browser.eval(
      `document.querySelector('.stream-entry[data-repo-id="${scratchRow.repoId}"] [data-ref="deleteBtn"]').click()`
    );
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${scratchRow.repoId}"] .delete-stream-bar') !== null`,
      5000,
      'inline row delete confirmation bar opened'
    );
    await browser.eval(
      `document.querySelector('.stream-entry[data-repo-id="${scratchRow.repoId}"] .delete-stream-bar button[type="submit"]').click()`
    );
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${scratchRow.repoId}"]') === null`,
      8000,
      'scratchRow deleted over SSE'
    );

    // 3. Inspector Merge: open scratchInspector, merge into surviveB -> Inspector stays open and switches to surviveB!
    await browser.eval(
      `document.querySelector('.stream-entry[data-repo-id="${scratchInspector.repoId}"] [data-ref="inspectBtn"]').click()`
    );
    await browser.waitForCondition(
      `document.getElementById('inspector-drawer').classList.contains('is-open') && document.querySelector('#inspector-merge-form [data-iref="mergeSelect"]') !== null`,
      5000,
      'inspector opened with Stream Maintenance merge form'
    );
    await browser.eval(`(() => {
      const sel = document.querySelector('#inspector-merge-form [data-iref="mergeSelect"]');
      sel.value = '${surviveB.repoId}';
      document.querySelector('#inspector-merge-form [data-iref="mergeSubmitBtn"]').click();
    })()`);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${scratchInspector.repoId}"]') === null && document.getElementById('inspector-drawer').classList.contains('is-open') && document.getElementById('inspector-title')?.textContent === 'Project Survive' && document.querySelector('[data-iref="totalEvents"]')?.textContent === '4'`,
      8000,
      'inspector redirected seamlessly to surviveB with 4 merged events'
    );

    // 4. Inspector Delete: two-step delete surviveB from Inspector -> drawer closes cleanly and row disappears
    await browser.eval(`document.querySelector('[data-iref="deleteTriggerBtn"]').click()`);
    await browser.waitForCondition(
      `!document.querySelector('[data-iref="deleteConfirmWrap"]').hidden`,
      5000,
      'inspector two-step delete confirmation revealed'
    );
    await browser.eval(`document.querySelector('[data-iref="deleteConfirmBtn"]').click()`);
    await browser.waitForCondition(
      `!document.getElementById('inspector-drawer').classList.contains('is-open') && document.querySelector('.stream-entry[data-repo-id="${surviveB.repoId}"]') === null`,
      8000,
      'inspector closed and surviveB deleted over SSE'
    );

    // 5. RBAC check on direct server with read-only principal (user:viewer) -> merge/delete controls hidden
    const readerRepo = await regRepo(catB.groupId, {
      slug: 'readonly-check',
      name: 'Readonly Check',
      ownerId: 'user:raul'
    });
    const readerBrowser = await MinimalCdpClient.launch(url);
    await readerBrowser.waitForCondition(
      `document.querySelector('#principal-select option[value="user:viewer"]') !== null`,
      10_000,
      'viewer principal hydrated in switcher'
    );
    await readerBrowser.eval(`(() => {
      const sel = document.getElementById('principal-select');
      sel.value = 'user:viewer';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await readerBrowser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${readerRepo.repoId}"]') !== null && document.querySelector('.stream-entry[data-repo-id="${readerRepo.repoId}"] [data-ref="deleteBtn"]').hidden === true`,
      10_000,
      'read-only principal sees stream with merge/delete glyphs hidden'
    );
    const readerRowState = await readerBrowser.eval<{ mergeHidden: boolean; deleteHidden: boolean }>(`(() => ({
      mergeHidden: Boolean(document.querySelector('.stream-entry[data-repo-id="${readerRepo.repoId}"] [data-ref="mergeBtn"]')?.hidden),
      deleteHidden: Boolean(document.querySelector('.stream-entry[data-repo-id="${readerRepo.repoId}"] [data-ref="deleteBtn"]')?.hidden)
    }))()`);
    expect(readerRowState).toEqual({ mergeHidden: true, deleteHidden: true });

    await readerBrowser.eval(
      `document.querySelector('.stream-entry[data-repo-id="${readerRepo.repoId}"] [data-ref="inspectBtn"]').click()`
    );
    await readerBrowser.waitForCondition(
      `document.getElementById('inspector-drawer').classList.contains('is-open')`,
      5000,
      'reader inspector opened'
    );
    const hasManageBlock = await readerBrowser.eval<boolean>(
      `document.querySelector('[data-iref="manageBlock"]') !== null`
    );
    expect(hasManageBlock).toBe(false);

    // Verify zero console errors, zero uncaught page errors, zero HTTP >= 400, zero REST read-polling!
    for (const client of [browser, readerBrowser]) {
      expect(client.consoleErrors).toEqual([]);
      expect(client.pageErrors).toEqual([]);
      const failedHttp = client.networkRequests.filter(
        (r) => typeof r.status === 'number' && r.status >= 400 && !r.url.endsWith('/favicon.ico')
      );
      expect(failedHttp).toEqual([]);
      const forbiddenReads = client.networkRequests.filter(
        (r) =>
          r.method === 'GET' &&
          /\/api\/v1\/(aggregations|repos|events|tenants|groups|principals)/.test(r.url)
      );
      expect(forbiddenReads).toEqual([]);
    }
    expect(tenant.tenantId).toBeTruthy();
  }, 45_000);

  it('prevents duplicate System Admin selector options, cascade-hides deleted tenant streams with zero ghosts, and merges duplicate tenants live from Settings over SSE', async () => {
    const { url, tenant: mainTenant, catA, repo: mainRepo } = await seedLiveBridge();
    const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-admin-tok' };

    // Explicitly register system:admin in principals so we verify #principal-select never renders it twice
    await fetch(`${url}/api/v1/principals`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ principalId: 'system:admin', displayName: 'System Admin', kind: 'system', isAdmin: true })
    });

    // Create a duplicate tenant to merge + a throwaway tenant to delete (with active category + stream)
    const dupTenant = (
      (await (
        await fetch(`${url}/api/v1/tenants`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({ slug: 'shadow-duplicate', name: 'Shadow Duplicate', ownerId: 'user:raul' })
        })
      ).json()) as { tenant: { tenantId: string; name: string } }
    ).tenant;
    const dupCat = (
      (await (
        await fetch(`${url}/api/v1/tenants/${dupTenant.tenantId}/groups`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({ slug: 'alpha-ops', name: 'Alpha Ops', ownerId: 'user:raul' })
        })
      ).json()) as { group: { groupId: string } }
    ).group;
    const dupExtraRepo = (
      (await (
        await fetch(`${url}/api/v1/groups/${dupCat.groupId}/repos`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({
            slug: 'merged-extra-stream',
            name: 'Merged Extra Stream',
            ownerId: 'user:raul',
            workspaceId: 'ws-e2e-merged-extra'
          })
        })
      ).json()) as { repo: { repoId: string } }
    ).repo;

    const throwawayTenant = (
      (await (
        await fetch(`${url}/api/v1/tenants`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({ slug: 'ghost-check-org', name: 'Ghost Check Org', ownerId: 'user:raul' })
        })
      ).json()) as { tenant: { tenantId: string; name: string } }
    ).tenant;
    const throwawayCat = (
      (await (
        await fetch(`${url}/api/v1/tenants/${throwawayTenant.tenantId}/groups`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({ slug: 'ghost-cat', name: 'Ghost Cat', ownerId: 'user:raul' })
        })
      ).json()) as { group: { groupId: string } }
    ).group;
    const throwawayRepo = (
      (await (
        await fetch(`${url}/api/v1/groups/${throwawayCat.groupId}/repos`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({ slug: 'ghost-stream', name: 'Ghost Stream', ownerId: 'user:raul' })
        })
      ).json()) as { repo: { repoId: string } }
    ).repo;

    const nowIso = new Date().toISOString();
    await fetch(`${url}/api/v1/repos/${dupExtraRepo.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        events: [
          makeHashChainedEvent('0'.repeat(64), 1, {
            id: 'e2e-dup-tenant-ev-1',
            timestamp: nowIso,
            type: 'git.commit',
            summary: 'Commit from duplicate tenant'
          })
        ]
      })
    });
    await fetch(`${url}/api/v1/repos/${throwawayRepo.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        events: [
          makeHashChainedEvent('0'.repeat(64), 1, {
            id: 'e2e-ghost-tenant-ev-1',
            timestamp: nowIso,
            type: 'git.commit',
            summary: 'Commit inside throwaway tenant'
          })
        ]
      })
    });

    const browser = await MinimalCdpClient.launch(url);
    await browser.waitForCondition(
      `document.querySelector('.stream-entry[data-repo-id="${mainRepo.repoId}"]') !== null && document.querySelector('.stream-entry[data-repo-id="${dupExtraRepo.repoId}"]') !== null && document.querySelector('.stream-entry[data-repo-id="${throwawayRepo.repoId}"]') !== null`,
      10_000,
      'all three tenant streams hydrated over SSE'
    );

    // 1. Assert #principal-select has exactly ONE system:admin option (zero duplicate System Admin)
    const sysAdminOptCount = await browser.eval<number>(
      `document.querySelectorAll('#principal-select option[value="system:admin"]').length`
    );
    expect(sysAdminOptCount).toBe(1);

    // 2. Open Settings -> Tenants and delete throwawayTenant -> verify zero ghost tenant, category, or stream!
    await browser.eval(`document.getElementById('settings-btn').click()`);
    await browser.waitForCondition(`document.getElementById('settings-dialog')?.open === true`, 5000, 'settings opened');
    await browser.eval(`document.getElementById('settings-tab-tenants').click()`);
    await browser.waitForCondition(
      `document.querySelector('#settings-tenants-list .settings-row[data-tenant-id="${throwawayTenant.tenantId}"]') !== null`,
      5000,
      'tenants tab rendered'
    );

    await browser.eval(
      `document.querySelector('#settings-tenants-list .settings-row[data-tenant-id="${throwawayTenant.tenantId}"] [data-delete-btn]').click()`
    );
    await browser.waitForCondition(
      `document.querySelector('#settings-tenants-list .settings-row[data-tenant-id="${throwawayTenant.tenantId}"]') === null && document.querySelector('.stream-entry[data-repo-id="${throwawayRepo.repoId}"]') === null && document.querySelector('.tenant-sector[data-bucket-key="${throwawayTenant.tenantId}"]') === null`,
      8000,
      'throwaway tenant, category, and stream vanished cleanly over SSE with zero ghosts'
    );

    // Verify throwaway tenant's categories also vanished from Settings -> Categories tab
    await browser.eval(`document.getElementById('settings-tab-categories').click()`);
    await browser.waitForCondition(
      `document.getElementById('settings-categories-list') !== null`,
      5000,
      'categories tab rendered'
    );
    const ghostCatStillVisible = await browser.eval<boolean>(
      `document.querySelector('#settings-categories-list .settings-row[data-group-id="${throwawayCat.groupId}"]') !== null`
    );
    expect(ghostCatStillVisible).toBe(false);

    // 3. Switch back to Settings -> Tenants and merge dupTenant into mainTenant live over SSE!
    await browser.eval(`document.getElementById('settings-tab-tenants').click()`);
    await browser.waitForCondition(
      `document.querySelector('#settings-tenants-list .settings-row[data-tenant-id="${dupTenant.tenantId}"] [data-merge-tenant-btn]') !== null`,
      5000,
      'merge button visible for duplicate tenant'
    );
    await browser.eval(
      `document.querySelector('#settings-tenants-list .settings-row[data-tenant-id="${dupTenant.tenantId}"] [data-merge-tenant-btn]').click()`
    );
    await browser.waitForCondition(
      `document.querySelector('form[data-merge-tenant="${dupTenant.tenantId}"] select[name="targetTenantId"]') !== null`,
      5000,
      'tenant merge form opened'
    );
    await browser.eval(`(() => {
      const f = document.querySelector('form[data-merge-tenant="${dupTenant.tenantId}"]');
      f.querySelector('select[name="targetTenantId"]').value = '${mainTenant.tenantId}';
      f.querySelector('button[type="submit"]').click();
    })()`);

    await browser.waitForCondition(
      `document.querySelector('#settings-tenants-list .settings-row[data-tenant-id="${dupTenant.tenantId}"]') === null && document.querySelectorAll('#settings-tenants-list .settings-row').length === 1`,
      8000,
      'duplicate tenant merged and removed from Settings -> Tenants live over SSE'
    );

    // Close Settings and verify Merged Extra Stream now lives inside mainTenant's Alpha Ops band!
    await browser.eval(`document.getElementById('settings-close-btn').click()`);
    await browser.waitForCondition(
      `document.querySelector('.tenant-sector[data-bucket-key="${dupTenant.tenantId}"]') === null && Array.from(document.querySelectorAll('.group-band[data-group-id="${catA.groupId}"] .stream-entry')).some(el => el.textContent.includes('Merged Extra Stream'))`,
      8000,
      'migrated stream rendered inside mainTenant Alpha Ops band and duplicate tenant sector removed'
    );

    // Zero errors & zero REST read-polling
    expect(browser.consoleErrors).toEqual([]);
    expect(browser.pageErrors).toEqual([]);
    const failedHttp = browser.networkRequests.filter(
      (r) => typeof r.status === 'number' && r.status >= 400 && !r.url.endsWith('/favicon.ico')
    );
    expect(failedHttp).toEqual([]);
    const forbiddenReads = browser.networkRequests.filter(
      (r) =>
        r.method === 'GET' &&
        /\/api\/v1\/(aggregations|repos|events|tenants|groups|principals)/.test(r.url)
    );
    expect(forbiddenReads).toEqual([]);
  }, 45_000);

  it('completes real Chromium CLI device-code browser approval (?cliAuth=XXXX-XXXX) via Local Auth and delivers a live CLI token once', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1b-e2e-cliauth-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        allowDevHeaderAuth: false,
        localAuth: {
          adminEmails: ['onimurasame@gmail.com'],
          adminPassword: 'e2e-cli-login-pass'
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // 1. CLI initiates device-code login -> gets verificationUrl (?cliAuth=XXXX-XXXX)
    const startRes = await fetch(`${url}/api/v1/auth/cli/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client: 'numberone-cli',
        hostname: 'antigravity-devbox',
        deviceName: 'n1 on antigravity-devbox'
      })
    });
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as {
      requestId: string;
      pollSecret: string;
      userCode: string;
      verificationUrl: string;
    };

    // 2. Real Chromium opens verificationUrl while signed out -> auto-opens #token-dialog with CLI notice
    const browser = await MinimalCdpClient.launch(started.verificationUrl);
    await browser.waitForCondition(
      `document.getElementById('token-dialog')?.open === true && document.getElementById('modal-cli-auth-notice')?.hidden === false && document.getElementById('modal-cli-auth-notice')?.textContent?.includes('${started.userCode}')`,
      10_000,
      'sign-in dialog auto-opened with CLI verification code notice'
    );

    // 3. User signs in with Local Email + Password -> #cli-auth-dialog opens automatically!
    await browser.eval(`(() => {
      document.getElementById('local-login-email').value = 'onimurasame@gmail.com';
      document.getElementById('local-login-password').value = 'e2e-cli-login-pass';
      document.getElementById('local-login-submit-btn').click();
    })()`);

    await browser.waitForCondition(
      `document.getElementById('cli-auth-dialog')?.open === true && document.getElementById('cli-auth-code-val')?.textContent?.trim() === '${started.userCode}' && document.getElementById('cli-auth-approve-btn')?.disabled === false`,
      10_000,
      'CLI approval dialog opened with matching userCode and enabled Approve button'
    );

    const hostText = await browser.eval<string>(`document.getElementById('cli-auth-host')?.textContent?.trim()`);
    expect(hostText).toBe('antigravity-devbox');

    // 4. User clicks Approve CLI Login
    await browser.eval(`document.getElementById('cli-auth-approve-btn').click()`);
    await browser.waitForCondition(
      `document.getElementById('cli-auth-feedback')?.hidden === false && document.getElementById('cli-auth-feedback')?.textContent?.includes('Approved')`,
      8000,
      'CLI approval confirmation feedback rendered'
    );

    // 5. CLI polls /api/v1/auth/cli/poll -> receives valid live token once and authenticates /api/v1/me!
    const pollRes = await fetch(`${url}/api/v1/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: started.requestId, pollSecret: started.pollSecret })
    });
    expect(pollRes.status).toBe(200);
    const pollJson = (await pollRes.json()) as {
      status: string;
      token: string;
      actor: { principalId: string; isSystemAdmin: boolean };
    };
    expect(pollJson.status).toBe('approved');
    expect(pollJson.token.startsWith('n1b_')).toBe(true);
    expect(pollJson.actor.isSystemAdmin).toBe(true);

    const meRes = await fetch(`${url}/api/v1/me`, {
      headers: { Authorization: `Bearer ${pollJson.token}` }
    });
    expect(meRes.status).toBe(200);

    // Zero browser errors & zero REST read-polling
    expect(browser.consoleErrors).toEqual([]);
    expect(browser.pageErrors).toEqual([]);
    const forbiddenReads = browser.networkRequests.filter(
      (r) =>
        r.method === 'GET' &&
        /\/api\/v1\/(aggregations|repos|events|tenants|groups|principals)/.test(r.url)
    );
    expect(forbiddenReads).toEqual([]);
  }, 45_000);
});



