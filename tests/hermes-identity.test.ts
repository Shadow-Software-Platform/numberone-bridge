import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

function findPython3(): string | null {
  for (const cand of [
    process.env.PYTHON,
    'python3',
    'python',
    'C:\\Program Files\\Python312\\python.exe'
  ]) {
    if (!cand) continue;
    const probe = spawnSync(cand, ['-c', 'import sys; assert sys.version_info >= (3, 11)'], {
      stdio: 'ignore'
    });
    if (probe.status === 0) return cand;
  }
  return null;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Hermes Agent First-Class Identity in Number One Bridge', () => {
  it('maps hermes and hermes-agent to hrm in Bridge UI formatters', async () => {
    const fmtMod = (await import(new URL('../ui/js/formatters.js', import.meta.url).href)) as {
      shortHarnessCode: (h: string) => string;
    };
    expect(fmtMod.shortHarnessCode('hermes')).toBe('hrm');
    expect(fmtMod.shortHarnessCode('hermes-agent')).toBe('hrm');
    expect(fmtMod.shortHarnessCode('HERMES')).toBe('hrm');
  });

  it('ingests Hermes lightweight events with verified SHA-256 chain, subagent lineage, prompt traces, and live SSE growth', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1b-hermes-identity-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'hermes-bridge-secret-token', allowDevHeaderAuth: false }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const headers = {
      Authorization: 'Bearer hermes-bridge-secret-token',
      'Content-Type': 'application/json',
      'User-Agent': 'numberone-hermes-plugin/1.0.0 (hermes-agent; harness=hermes)',
      'X-NumberOne-Harness': 'hermes'
    };

    // Provision Shadow Software Platform -> Agents -> Hermes Agent
    const tRes = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'shadow-software-platform', name: 'Shadow Software Platform' })
    });
    expect(tRes.status).toBe(201);
    const { tenant } = (await tRes.json()) as { tenant: { tenantId: string } };

    const gRes = await fetch(`${url}/api/v1/tenants/${tenant.tenantId}/groups`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'agents', name: 'Agents' })
    });
    expect(gRes.status).toBe(201);
    const { group } = (await gRes.json()) as { group: { groupId: string } };

    const rRes = await fetch(`${url}/api/v1/groups/${group.groupId}/repos`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'hermes-agent',
        name: 'Hermes Agent',
        tags: ['hermes', 'ai-agent']
      })
    });
    expect(rRes.status).toBe(201);
    const { repo } = (await rRes.json()) as { repo: { repoId: string } };

    // Open live SSE subscription before shipping events
    const ac = new AbortController();
    const sseRes = await fetch(`${url}/api/v1/sse?groupBy=tenant`, {
      headers: {
        Authorization: 'Bearer hermes-bridge-secret-token',
        Accept: 'text/event-stream'
      },
      signal: ac.signal
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    // Wait for initial snapshot frame
    while (!sseBuffer.includes('event: snapshot') || !sseBuffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
    }

    // Ship Hermes session + subagent + compaction + prompt events
    const ingestRes = await fetch(`${url}/api/v1/repos/${repo.repoId}/streams/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        events: [
          {
            sourceEventId: 'hermes-sess-start-001',
            type: 'harness.switched',
            summary: '[Hermes] Started session on api_server',
            actor: { kind: 'ai-agent', id: 'agent:hermes', name: 'Hermes' },
            harness: 'hermes',
            sessionId: 'sess-h-1',
            correlationId: 'hermes-task:sess-h-1',
            tags: ['hermes', 'session-start'],
            payload: {
              agent: {
                id: 'hermes:sess-h-1',
                name: 'Hermes',
                role: 'hermes-agent',
                kind: 'chat',
                harness: 'hermes',
                status: 'running',
                rootAgentId: 'hermes:sess-h-1',
                taskStreamId: 'hermes-task:sess-h-1'
              },
              taskStream: {
                id: 'hermes-task:sess-h-1',
                title: 'Hermes session (api_server)',
                kind: 'chat',
                phase: 'spawn',
                status: 'running',
                agentId: 'hermes:sess-h-1',
                agentName: 'Hermes',
                harness: 'hermes'
              }
            }
          },
          {
            sourceEventId: 'hermes-sub-001',
            type: 'harness.switched',
            summary: '[Hermes] Spawned subagent (researcher): Verify Bridge API',
            actor: { kind: 'ai-agent', id: 'agent:hermes', name: 'Hermes' },
            harness: 'hermes',
            sessionId: 'sess-h-child-1',
            correlationId: 'hermes-subtask:sub-1',
            tags: ['hermes', 'subagent'],
            payload: {
              agent: {
                id: 'hermes:sub:sub-1',
                name: 'Hermes (researcher)',
                role: 'researcher',
                kind: 'subagent',
                harness: 'hermes',
                status: 'running',
                parentAgentId: 'hermes:sess-h-1',
                rootAgentId: 'hermes:sess-h-1',
                taskStreamId: 'hermes-subtask:sub-1',
                parentTaskStreamId: 'hermes-task:sess-h-1'
              },
              taskStream: {
                id: 'hermes-subtask:sub-1',
                title: 'Verify Bridge API',
                kind: 'subagent',
                phase: 'spawn',
                status: 'running',
                agentId: 'hermes:sub:sub-1',
                agentName: 'Hermes (researcher)',
                parentAgentId: 'hermes:sess-h-1',
                parentTaskStreamId: 'hermes-task:sess-h-1',
                rootTaskStreamId: 'hermes-task:sess-h-1',
                harness: 'hermes'
              }
            }
          },
          {
            sourceEventId: 'hermes-turn-001',
            type: 'chat.turn',
            summary: '[Hermes] Check Bridge health',
            actor: { kind: 'ai-agent', id: 'agent:hermes', name: 'Hermes' },
            harness: 'hermes',
            sessionId: 'sess-h-1',
            correlationId: 'hermes-task:sess-h-1',
            input: 'Check Bridge health',
            output: 'Bridge is healthy and verified.',
            model: 'gemini-4-neon',
            tags: ['hermes', 'turn'],
            payload: {}
          }
        ]
      })
    });
    expect(ingestRes.status).toBe(202);
    const ingestBody = (await ingestRes.json()) as { acceptedCount: number; duplicateCount: number };
    expect(ingestBody.acceptedCount).toBe(3);

    // Confirm real-time SSE stream.growth carries harness="hermes"
    const deadline = Date.now() + 4000;
    while (!sseBuffer.includes('event: stream.growth') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
    }
    ac.abort();
    expect(sseBuffer).toContain('event: stream.growth');
    expect(sseBuffer).toContain('"harness":"hermes"');

    // Inspect projection via REST
    const repoViewRes = await fetch(`${url}/api/v1/repos/${repo.repoId}`, { headers });
    expect(repoViewRes.status).toBe(200);
    const { repo: repoView } = (await repoViewRes.json()) as {
      repo: {
        metrics: { totalEvents: number; chainIntegrity: string; harnesses: Record<string, { count: number }> };
        agents: Array<{ id: string; harness: string; parentAgentId?: string }>;
        taskStreams: Array<{ id: string; harness: string; parentTaskStreamId?: string }>;
      };
    };
    expect(repoView.metrics.totalEvents).toBe(3);
    expect(repoView.metrics.chainIntegrity).toBe('verified');
    expect(repoView.metrics.harnesses.hermes?.count).toBe(3);
    expect(repoView.agents.some((a) => a.id === 'hermes:sess-h-1' && a.harness === 'hermes')).toBe(true);
    expect(
      repoView.agents.some(
        (a) => a.id === 'hermes:sub:sub-1' && a.parentAgentId === 'hermes:sess-h-1'
      )
    ).toBe(true);
    expect(
      repoView.taskStreams.some(
        (t) => t.id === 'hermes-subtask:sub-1' && t.parentTaskStreamId === 'hermes-task:sess-h-1'
      )
    ).toBe(true);

    const integrity = await engine.verifyIntegrity();
    expect(integrity.valid).toBe(true);
  });

  it('connects the live Python Hermes plugin end-to-end against a real BridgeHttpServer with gzip and verifies Hermes stream projection', async () => {
    const py = findPython3();
    const siblingPluginDir = path.resolve(process.cwd(), '../numberone/integrations/hermes-plugin');
    if (!py || !fs.existsSync(path.join(siblingPluginDir, '__init__.py'))) {
      return;
    }

    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1b-hermes-py-e2e-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'n1b_live_py_e2e_secret_987654', allowDevHeaderAuth: false }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const script = [
      'import importlib.util, json, sys, types',
      'from pathlib import Path',
      `plugin_dir = Path(${JSON.stringify(siblingPluginDir)})`,
      'ns = types.ModuleType("hermes_plugins"); ns.__path__ = []; sys.modules["hermes_plugins"] = ns',
      'spec = importlib.util.spec_from_file_location("hermes_plugins.numberone", plugin_dir / "__init__.py", submodule_search_locations=[str(plugin_dir)])',
      'mod = importlib.util.module_from_spec(spec); mod.__package__ = "hermes_plugins.numberone"; mod.__path__ = [str(plugin_dir)]; sys.modules["hermes_plugins.numberone"] = mod',
      'spec.loader.exec_module(mod)',
      'class Ctx:',
      '    profile_name = "default"',
      '    def __init__(self):',
      '        self.tools = {}; self.hooks = {}; self._unload = []',
      `        self.cfg = {"bridge_url": ${JSON.stringify(url)}, "bridge_token": "n1b_live_py_e2e_secret_987654", "allow_private_hosts": True, "auto_stream": True, "auto_provision": True}`,
      '    def get_config(self, k, d=None): return self.cfg.get(k, d)',
      '    def session_cwd(self): return ""',
      '    def register_tool(self, name, toolset, schema, handler, **kw): self.tools[name] = handler',
      '    def register_hook(self, name, cb, **kw): self.hooks.setdefault(name, []).append(cb)',
      '    def on_unload(self, cb): self._unload.append(cb)',
      '    def fire(self, name, **kw): [cb(**kw) for cb in self.hooks.get(name, [])]',
      'ctx = Ctx()',
      'runtime = mod.register(ctx)',
      'status = json.loads(ctx.tools["numberone_bridge"]({"action": "status"}))',
      'ctx.fire("on_session_open", session_id="live-e2e-1", platform="api_server", reason="create")',
      'ctx.fire("post_tool_call", tool_name="terminal", args={"command": "git status"}, result="{\\"ok\\": true}", session_id="live-e2e-1", duration_ms=19)',
      'ctx.fire("subagent_start", parent_session_id="live-e2e-1", child_session_id="live-e2e-child", child_subagent_id="s1", child_role="auditor", child_goal="Audit security")',
      'ctx.fire("subagent_stop", parent_session_id="live-e2e-1", child_session_id="live-e2e-child", child_role="auditor", child_summary="All green", child_status="completed", duration_ms=320)',
      'ctx.fire("post_compaction", session_id="live-e2e-1", kind="summarize", reason="pre_api", before_tokens=50000, after_tokens=12000, messages_removed=15)',
      'ctx.fire("post_llm_call", session_id="live-e2e-1", user_message="Audit repo", assistant_response="Repo audited cleanly.", model="gemini-4-neon", platform="api_server", turn_id="t1")',
      'lesson = json.loads(ctx.tools["numberone_record"]({"kind": "lesson", "title": "Live E2E Lesson", "problem": "P", "root_cause": "R", "resolution": "Fix", "prevention_rule": "Prevent"}, session_id="live-e2e-1"))',
      'decision = json.loads(ctx.tools["numberone_record"]({"kind": "decision", "title": "Use Hermes plugin", "decision": "Stream directly to Bridge"}, session_id="live-e2e-1"))',
      'ctx.fire("on_session_finalize", session_id="live-e2e-1", platform="api_server", reason="complete")',
      'drained = runtime.emitter.flush(timeout=5.0)',
      'for cb in reversed(ctx._unload): cb()',
      'print(json.dumps({"status": status, "lesson": lesson, "decision": decision, "drained": drained, "emitter": runtime.emitter.stats()}))'
    ].join('\n');

    const { stdout: pyStdout } = await execFileAsync(py, ['-c', script], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    });
    const out = JSON.parse(pyStdout.trim());
    expect(out.status.ok).toBe(true);
    expect(out.status.health.status).toBe('ok');
    expect(out.lesson.ok).toBe(true);
    expect(out.decision.ok).toBe(true);
    expect(out.drained).toBe(true);
    expect(out.emitter.errors, `emitter lastError: ${out.emitter.lastError}`).toBe(0);

    // Assert real BridgeHttpServer CQRS projection state!
    const reposRes = await fetch(`${url}/api/v1/repos`, {
      headers: { Authorization: 'Bearer n1b_live_py_e2e_secret_987654' }
    });
    expect(reposRes.status).toBe(200);
    const { repos } = (await reposRes.json()) as {
      repos: Array<{
        repoId: string;
        slug: string;
        tenantSlug: string;
        groupSlug: string;
        metrics: {
          totalEvents: number;
          chainIntegrity: string;
          lessonsCount: number;
          decisionsCount: number;
          harnesses: Record<string, { count: number }>;
        };
        agents: Array<{ id: string; harness: string; status: string; parentAgentId?: string }>;
        taskStreams: Array<{ id: string; harness: string; status: string; parentTaskStreamId?: string }>;
      }>;
    };
    expect(repos.length).toBe(1);
    const hermesRepo = repos[0]!;
    expect(hermesRepo.tenantSlug).toBe('shadow-software-platform');
    expect(hermesRepo.groupSlug).toBe('agents');
    expect(hermesRepo.slug).toBe('hermes-agent');
    expect(hermesRepo.metrics.chainIntegrity).toBe('verified');
    expect(hermesRepo.metrics.totalEvents).toBe(9);
    expect(hermesRepo.metrics.harnesses.hermes?.count).toBe(9);
    expect(hermesRepo.metrics.lessonsCount).toBe(1);
    expect(hermesRepo.metrics.decisionsCount).toBe(1);
    expect(hermesRepo.agents.some((a) => a.id === 'hermes:live-e2e-1' && a.harness === 'hermes')).toBe(true);
    expect(
      hermesRepo.agents.some(
        (a) =>
          a.id === 'hermes:sub:s1' &&
          a.parentAgentId === 'hermes:live-e2e-1' &&
          a.status === 'completed'
      )
    ).toBe(true);
    expect(hermesRepo.agents.some((a) => a.id === 'hermes:sub:live-e2e-child')).toBe(false);

    const integrity = await engine.verifyIntegrity();
    expect(integrity.valid).toBe(true);
  });
});
