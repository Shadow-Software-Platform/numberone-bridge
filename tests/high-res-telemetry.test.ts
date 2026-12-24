import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAntigravityTranscriptLine } from '../src/connector/antigravity-connector.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { PROJECTION_SCHEMA_VERSION } from '../src/projections/bridge-projection.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('High-Resolution Telemetry & Native Antigravity Transcript Resolution', () => {
  it('parses native Antigravity USER_INPUT, PLANNER_RESPONSE (with tool_calls & tokens), and SYSTEM_MESSAGE with secret redaction', () => {
    const userLine = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-24T15:00:00.000Z',
      text: 'Increase telemetry resolution using token sk-proj-supersecretkey1234567890abcdef'
    });
    const parsedUser = parseAntigravityTranscriptLine(userLine, {
      conversationId: 'conv-native-001',
      lineNumber: 1,
      transcriptPath: '/tmp/conv-native-001/transcript.jsonl'
    });
    expect(parsedUser).not.toBeNull();
    expect(parsedUser!.actor.kind).toBe('human');
    expect(parsedUser!.type).toBe('chat.turn');
    expect(parsedUser!.summary).toContain('[user]');
    expect(parsedUser!.summary).not.toContain('sk-proj-supersecretkey');
    expect(parsedUser!.payload.stepIndex).toBe(0);

    const plannerLine = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-24T15:00:04.250Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 48200,
      cache_read_tokens: 34100,
      output_tokens: 1420,
      latency_ms: 215,
      thinking: 'Inspecting projection schema before updating bucket size.',
      tool_calls: [
        { name: 'read_file', args: { Path: 'src/projections/bridge-projection.ts' }, duration_ms: 18 },
        { name: 'edit_file', args: { Path: 'src/domain/commands.ts', secret: 'ghp_123456789012345678901234567890123456' }, duration_ms: 42 }
      ]
    });
    const parsedPlanner = parseAntigravityTranscriptLine(plannerLine, {
      conversationId: 'conv-native-001',
      lineNumber: 2,
      transcriptPath: '/tmp/conv-native-001/transcript.jsonl'
    });
    expect(parsedPlanner).not.toBeNull();
    expect(parsedPlanner!.actor.kind).toBe('ai-agent');
    expect(parsedPlanner!.type).toBe('chat.turn');
    expect(parsedPlanner!.payload.model).toBe('gemini-4-neon-xhigh');
    expect(parsedPlanner!.payload.inputTokens).toBe(48200);
    expect(parsedPlanner!.payload.cacheReadTokens).toBe(34100);
    expect(parsedPlanner!.payload.outputTokens).toBe(1420);
    expect(parsedPlanner!.payload.stepIndex).toBe(1);
    expect(parsedPlanner!.payload.toolCallCount).toBe(2);
    const toolCalls = parsedPlanner!.payload.toolCalls as Array<{ name: string; argsPreview?: string }>;
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]!.name).toBe('read_file');
    expect(toolCalls[1]!.name).toBe('edit_file');
    expect(toolCalls[1]!.argsPreview).not.toContain('ghp_123456789012345678901234567890123456');
    expect(parsedPlanner!.tags).toContain('tool:read_file');
    expect(parsedPlanner!.tags).toContain('tool:edit_file');

    const sysLine = JSON.stringify({
      step_index: 2,
      source: 'SYSTEM_SDK',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-24T15:00:05.000Z',
      text: 'Background task finished'
    });
    const parsedSys = parseAntigravityTranscriptLine(sysLine, {
      conversationId: 'conv-native-001',
      lineNumber: 3,
      transcriptPath: '/tmp/conv-native-001/transcript.jsonl'
    });
    expect(parsedSys).not.toBeNull();
    expect(parsedSys!.actor.kind).toBe('watcher');
  });

  it('preserves redacted high-res domain telemetry, computes 60x4s buckets, latency percentiles, tokens, code churn, tool rankings, and survives cold replay', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-hires-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir });
    await engine.start();

    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, {
      slug: 'shadow-platform',
      name: 'Shadow Platform'
    });
    const { group } = await engine.createGroup(admin, tenant.tenantId, {
      slug: 'core-eng',
      name: 'Core Engineering'
    });
    const { repo } = await engine.registerRepo(admin, group.groupId, {
      slug: 'bridge-core',
      name: 'Bridge Core'
    });

    const nowIso = new Date().toISOString();
    await engine.ingestStreamEvents(admin, repo.repoId, {
      events: [
        {
          type: 'chat.turn',
          harness: 'antigravity',
          sessionId: 'sess-alpha',
          summary: 'Planner pass with 2 tools',
          model: 'gemini-4-neon-xhigh',
          latencyMs: 120,
          inputTokens: 20000,
          outputTokens: 1200,
          cacheReadTokens: 15000,
          stepIndex: 3,
          timestamp: nowIso,
          payload: {
            toolCalls: [
              { name: 'read_file', argsPreview: 'src/core/types.ts', status: 'ok', durationMs: 14 },
              { name: 'edit_file', argsPreview: 'token=ghp_abcdefghijklmnopqrstuvwxyz1234567890', status: 'ok', durationMs: 32 }
            ]
          }
        },
        {
          type: 'git.commit',
          harness: 'git',
          sessionId: 'sess-alpha',
          summary: 'Commit high-res telemetry',
          timestamp: nowIso,
          payload: {
            branch: 'master',
            sha: 'deadbeef12345678',
            filesChanged: 4,
            insertions: 180,
            deletions: 25,
            subject: 'feat: high-res telemetry'
          }
        },
        {
          type: 'exec.completed',
          harness: 'cli',
          sessionId: 'sess-beta',
          summary: 'vitest passed',
          timestamp: nowIso,
          payload: {
            command: 'npm test',
            exitCode: 0,
            durationMs: 420,
            stdoutBytes: 2400,
            stderrBytes: 0,
            stdoutExcerpt: 'All 92 tests passed'
          }
        },
        {
          type: 'officer.kpi.measured',
          harness: 'mcp',
          sessionId: 'sess-beta',
          summary: 'Security Officer KPI 99',
          timestamp: nowIso,
          payload: {
            officer: 'security',
            score: 99
          }
        }
      ]
    });

    expect(PROJECTION_SCHEMA_VERSION).toBe(3);

    const view = engine.projection.buildRepoStreamView(admin, repo.repoId)!;
    expect(view).not.toBeNull();
    expect(view.metrics.growthSeries).toHaveLength(60);
    expect(view.metrics.totalInputTokens).toBe(20000);
    expect(view.metrics.totalOutputTokens).toBe(1200);
    expect(view.metrics.totalCacheReadTokens).toBe(15000);
    expect(view.metrics.totalTokens).toBe(21200);
    expect(view.metrics.toolCallsCount).toBe(2);
    expect(view.metrics.topTools?.map((t) => t.name)).toEqual(['read_file', 'edit_file']);
    expect(view.metrics.linesAdded).toBe(180);
    expect(view.metrics.linesRemoved).toBe(25);
    expect(view.metrics.avgLatencyMs).toBeGreaterThanOrEqual(100);
    expect(view.metrics.p50LatencyMs).toBeGreaterThanOrEqual(0);
    expect(view.metrics.p95LatencyMs).toBeGreaterThanOrEqual(120);
    expect(view.metrics.maxLatencyMs).toBe(420);
    expect(view.metrics.healthScore).toBe(100);
    expect(view.metrics.sessions).toHaveLength(2);

    // Check secret redaction inside stored telemetry & officerRole/kpiScore exposure
    const chatEv = view.recentEvents.find((e) => e.type === 'chat.turn')!;
    expect(chatEv.telemetry?.latencyMs).toBe(120);
    expect(chatEv.telemetry?.cacheHitPct).toBe(75);
    expect(chatEv.telemetry?.toolCalls?.[1]?.argsPreview).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');

    const gitEv = view.recentEvents.find((e) => e.type === 'git.commit')!;
    expect(gitEv.telemetry?.branch).toBe('master');
    expect(gitEv.telemetry?.insertions).toBe(180);
    expect(gitEv.telemetry?.deletions).toBe(25);

    const kpiEv = view.recentEvents.find((e) => e.type === 'officer.kpi.measured')!;
    expect(kpiEv.officerRole).toBe('security');
    expect(kpiEv.kpiScore).toBe(99);

    // Check Fleet Rollup aggregation
    const agg = engine.projection.buildAggregatedView(admin, { groupBy: 'tenant' });
    expect(agg.totals.totalTokens).toBe(21200);
    expect(agg.totals.toolCallsCount).toBe(2);
    expect(agg.totals.linesAdded).toBe(180);
    expect(agg.totals.linesRemoved).toBe(25);
    expect(agg.totals.growthSeries).toHaveLength(60);

    // Verify cold journal replay produces identical high-res metrics
    await engine.stop();
    const replayedEngine = new BridgeEngine({ dataDir });
    await replayedEngine.start();
    const replayedView = replayedEngine.projection.buildRepoStreamView(admin, repo.repoId)!;
    expect(replayedView.metrics.totalTokens).toBe(21200);
    expect(replayedView.metrics.linesAdded).toBe(180);
    expect(replayedView.metrics.toolCallsCount).toBe(2);
    expect(replayedView.metrics.sessions).toHaveLength(2);
    await replayedEngine.stop();
  });
});
