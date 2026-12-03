import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';
import { BridgeViewerWebProxy } from '../src/viewer/web-proxy.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];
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

  public static async launch(url: string): Promise<MinimalCdpClient> {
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
    await browser.waitForCondition(`document.querySelector('.cat-inline-form input[name="name"]') !== null`, 5000, 'create category form');
    await browser.eval(`(() => {
      const f = document.querySelector('.cat-inline-form');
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
    await browser.waitForCondition(`document.querySelector('.cat-inline-form input[name="name"]')?.value === 'Gamma QA'`, 5000, 'edit category form');
    await browser.eval(`(() => {
      const f = document.querySelector('.cat-inline-form');
      const n = f.querySelector('input[name="name"]');
      n.value = 'Gamma Verified';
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
});

