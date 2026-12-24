import { AuthenticatedPrincipal, NumberOneEventType } from '../core/types.js';
import { BridgeEngine } from '../engine/bridge-engine.js';

const SYSTEM_ADMIN: AuthenticatedPrincipal = {
  principalId: 'system:admin',
  displayName: 'Bridge System Admin',
  isSystemAdmin: true,
  authMethod: 'admin_token'
};

interface EventTemplate {
  type: NumberOneEventType;
  harness: string;
  actorKind: 'human' | 'ai-agent' | 'numberone' | 'officer' | 'watcher' | 'git-hook';
  summary: (repoName: string, tick: number) => string;
  tags: string[];
  paths: string[];
  buildPayload: (repoName: string, tick: number) => Record<string, unknown>;
}

const TEMPLATES: EventTemplate[] = [
  {
    type: 'fs.modified',
    harness: 'watcher',
    actorKind: 'watcher',
    summary: (r, t) => `Modified non-blocking stream handler in ${r} (rev ${t})`,
    tags: ['fs', 'non-blocking'],
    paths: ['src/core/stream-store.ts', 'src/server/http-server.ts'],
    buildPayload: (_r, t) => ({ linesAdded: 12 + (t % 35), linesRemoved: 4 + (t % 11), diffSnippet: '+ async function flushSegment() {}' })
  },
  {
    type: 'git.commit',
    harness: 'git-hook',
    actorKind: 'git-hook',
    summary: (r, t) => `feat(${r}): commit #${t} hardening hash-chain verification`,
    tags: ['git', 'release'],
    paths: ['src/store/async-event-store.ts'],
    buildPayload: (_r, t) => ({
      branch: 'main',
      commitSha: `a94f${String(t).padStart(4, '0')}c812`,
      filesChanged: 3 + (t % 4),
      insertions: 28 + (t % 64),
      deletions: 7 + (t % 21),
      subject: `feat: commit #${t} hardening hash-chain verification`
    })
  },
  {
    type: 'chat.turn',
    harness: 'claude-code',
    actorKind: 'ai-agent',
    summary: (r) => `Reviewed backpressure queue bounds for ${r} SSE channels`,
    tags: ['ai-agent', 'sse'],
    paths: ['src/sse/sse-hub.ts'],
    buildPayload: (_r, t) => ({
      model: 'claude-4-sonnet',
      inputTokens: 12400 + (t % 9) * 1850,
      outputTokens: 640 + (t % 7) * 190,
      cacheReadTokens: 8200 + (t % 6) * 1100,
      latencyMs: 95 + (t % 180),
      toolCalls: [
        { name: 'read_file', argsPreview: 'src/sse/sse-hub.ts', status: 'ok', durationMs: 24 },
        { name: 'grep_search', argsPreview: 'maxClientQueue', status: 'ok', durationMs: 38 }
      ],
      tokenBudgetRemaining: 64200,
      consultedLessons: 2
    })
  },
  {
    type: 'chat.thinking',
    harness: 'antigravity',
    actorKind: 'ai-agent',
    summary: (r) => `Evaluating multi-tenant RBAC isolation invariants for ${r}`,
    tags: ['rbac', 'architecture'],
    paths: ['src/domain/rbac.ts'],
    buildPayload: (_r, t) => ({
      model: 'gemini-4-neon-xhigh',
      inputTokens: 18600 + (t % 11) * 2100,
      outputTokens: 920 + (t % 5) * 240,
      cacheReadTokens: 12900 + (t % 8) * 1200,
      latencyMs: 112 + (t % 210),
      toolCalls: [
        { name: 'edit_file', argsPreview: 'src/domain/rbac.ts', status: 'ok', durationMs: 42 }
      ],
      hypothesis: 'Group owner > collaborator > reader precedence stays monotonic',
      confidence: 0.96
    })
  },
  {
    type: 'exec.completed',
    harness: 'cli',
    actorKind: 'human',
    summary: (r, t) => `vitest run passed (48/48 specs) in ${r} [run #${t}]`,
    tags: ['tests', 'ci'],
    paths: ['tests/'],
    buildPayload: (_r, t) => ({
      command: 'npm test',
      exitCode: 0,
      durationMs: 420 + (t % 290),
      stdoutBytes: 1840 + (t % 600),
      stderrBytes: 0,
      stdoutExcerpt: '48/48 specs passed · 0 alerts · chain integrity verified'
    })
  },
  {
    type: 'lesson.captured',
    harness: 'cursor',
    actorKind: 'numberone',
    summary: (r) => `Lesson captured in ${r}: coalesce slow SSE consumers to snapshot resync`,
    tags: ['lesson', 'backpressure', 'sse'],
    paths: ['src/sse/sse-hub.ts'],
    buildPayload: () => ({
      severity: 'high',
      rootCause: 'Unbounded socket buffer growth under stalled browser tabs',
      preventionRule: 'Cap per-client queue at 256 frames and emit resync on drain'
    })
  },
  {
    type: 'directive.issued',
    harness: 'mcp',
    actorKind: 'numberone',
    summary: (r) => `Directive L2 in ${r}: zero synchronous fs.* calls on request path`,
    tags: ['directive', 'non-blocking'],
    paths: ['src/'],
    buildPayload: () => ({ severity: 'blocking', precedence: 'L2_NUMBER_ONE_DIRECTIVE' })
  },
  {
    type: 'crew.consensus',
    harness: 'codex',
    actorKind: 'officer',
    summary: (r) => `BMAD Bridge Crew reached consensus on ${r} release readiness`,
    tags: ['bmad', 'party-mode'],
    paths: ['Dockerfile', '.github/workflows/ci.yml'],
    buildPayload: () => ({ officers: ['engineering', 'security', 'bridge'], consensusReached: true })
  },
  {
    type: 'officer.kpi.measured',
    harness: 'mcp',
    actorKind: 'officer',
    summary: (r, t) => {
      const roles = ['engineering', 'security', 'bridge'];
      const role = roles[t % roles.length]!;
      return `Measured ${role} KPI score in ${r}`;
    },
    tags: ['kpi', 'evolution'],
    paths: ['src/'],
    buildPayload: (_r, t) => {
      const roles = ['engineering', 'security', 'bridge'];
      const officer = roles[t % roles.length]!;
      const score = 84 + ((t * 7) % 15);
      return { officer, score, delta: +1.4 };
    }
  },
  {
    type: 'issue.opened',
    harness: 'github',
    actorKind: 'human',
    summary: (r, t) => `Track VectorUX contract compatibility check #${t} in ${r}`,
    tags: ['issue', 'vectorux'],
    paths: ['docs/API_AND_SSE_CONTRACT.md'],
    buildPayload: (_r, t) => ({ issueId: `iss-${t % 5}`, priority: 'medium' })
  },
  {
    type: 'issue.resolved',
    harness: 'github',
    actorKind: 'human',
    summary: (r, t) => `Resolved stream contract verification #${t} in ${r}`,
    tags: ['issue', 'resolved'],
    paths: ['docs/API_AND_SSE_CONTRACT.md'],
    buildPayload: (_r, t) => ({ issueId: `iss-${t % 5}`, resolution: 'Verified by SSE contract test suite' })
  },
  {
    type: 'sync.pushed',
    harness: 'sync',
    actorKind: 'numberone',
    summary: (r, t) => `Mirrored batch #${t} from ${r} to distributed persistence fabric`,
    tags: ['sync', 'github'],
    paths: ['.numberone/sync/ledger.json'],
    buildPayload: (_r, t) => ({ backend: 'github', pushedCount: 3 + (t % 7) })
  },
  {
    type: 'harness.switched',
    harness: 'claude-code',
    actorKind: 'ai-agent',
    summary: (r, t) => `[orchestrator-${r}] Started subagent task stream: Audit & verify ${r} (#${t})`,
    tags: ['agent', 'task-stream', 'subagent'],
    paths: ['src/'],
    buildPayload: (r, t) => {
      const rootTaskId = `task-${r}-root-${Math.floor(t / 12)}`;
      return {
        agent: {
          id: `agent-${r}-lead`,
          name: `${r}-lead`,
          role: 'orchestrator',
          kind: 'harness',
          harness: 'claude-code',
          status: 'running',
          rootAgentId: `agent-${r}-lead`,
          taskStreamId: rootTaskId
        },
        taskStream: {
          id: rootTaskId,
          title: `Orchestrate ${r} verification pipeline`,
          kind: 'workflow',
          phase: 'spawn',
          status: 'running',
          agentId: `agent-${r}-lead`,
          agentName: `${r}-lead`,
          agentRole: 'orchestrator',
          rootTaskStreamId: rootTaskId,
          progressPct: 35
        },
        enrichment: {
          applied: true,
          sourceSeq: t,
          digest: `sha256-enrich-${String(t).padStart(6, '0')}`,
          lessonsCount: 4,
          directivesCount: 2
        }
      };
    }
  },
  {
    type: 'exec.started',
    harness: 'antigravity',
    actorKind: 'ai-agent',
    summary: (r) => `[subagent-sec] Running subtask in ${r}: npm run verify:security`,
    tags: ['exec', 'agent', 'task-stream', 'subagent'],
    paths: ['src/domain/rbac.ts'],
    buildPayload: (r, t) => {
      const rootTaskId = `task-${r}-root-${Math.floor(t / 12)}`;
      const childTaskId = `task-${r}-sub-${Math.floor(t / 12)}`;
      return {
        command: 'npm run verify:security -- --strict',
        pid: 14200 + (t % 900),
        agent: {
          id: `agent-${r}-sec`,
          name: 'security-auditor',
          role: 'security-reviewer',
          kind: 'subagent',
          harness: 'antigravity',
          status: 'running',
          parentAgentId: `agent-${r}-lead`,
          rootAgentId: `agent-${r}-lead`,
          taskStreamId: childTaskId,
          parentTaskStreamId: rootTaskId,
          pid: 14200 + (t % 900)
        },
        taskStream: {
          id: childTaskId,
          title: `Security & RBAC audit (${r})`,
          kind: 'subagent',
          phase: 'progress',
          status: 'running',
          agentId: `agent-${r}-sec`,
          agentName: 'security-auditor',
          agentRole: 'security-reviewer',
          parentTaskStreamId: rootTaskId,
          parentAgentId: `agent-${r}-lead`,
          rootTaskStreamId: rootTaskId,
          command: 'npm run verify:security -- --strict',
          pid: 14200 + (t % 900),
          progressPct: 68,
          excerpt: 'Scanning RBAC guards and SSE isolation boundaries'
        },
        enrichment: {
          applied: true,
          sourceSeq: t,
          digest: `sha256-sub-${String(t).padStart(6, '0')}`,
          lessonsCount: 4,
          directivesCount: 2
        }
      };
    }
  },
  {
    type: 'exec.completed',
    harness: 'cli',
    actorKind: 'human',
    summary: (r, t) => `[test-worker] Completed subprocess (${380 + (t % 240)}ms): vitest run ${r}`,
    tags: ['exec', 'agent', 'task-stream', 'subprocess', 'success'],
    paths: ['tests/'],
    buildPayload: (r, t) => {
      const rootTaskId = `task-${r}-root-${Math.floor(t / 12)}`;
      const childTaskId = `task-${r}-sub-${Math.floor(t / 12)}`;
      const procTaskId = `task-${r}-proc-${t % 4}`;
      const durationMs = 380 + (t % 240);
      return {
        command: `npx vitest run --project ${r}`,
        exitCode: 0,
        durationMs,
        pid: 18100 + (t % 900),
        agent: {
          id: `subproc-${r}-vitest-${t % 4}`,
          name: 'vitest-worker',
          role: 'subprocess',
          kind: 'subprocess',
          harness: 'cli',
          status: 'completed',
          parentAgentId: `agent-${r}-sec`,
          rootAgentId: `agent-${r}-lead`,
          taskStreamId: procTaskId,
          parentTaskStreamId: childTaskId,
          pid: 18100 + (t % 900),
          exitCode: 0
        },
        taskStream: {
          id: procTaskId,
          title: `Vitest verification (${r})`,
          kind: 'subprocess',
          phase: 'complete',
          status: 'completed',
          agentId: `subproc-${r}-vitest-${t % 4}`,
          agentName: 'vitest-worker',
          agentRole: 'subprocess',
          parentTaskStreamId: childTaskId,
          parentAgentId: `agent-${r}-sec`,
          rootTaskStreamId: rootTaskId,
          command: `npx vitest run --project ${r}`,
          pid: 18100 + (t % 900),
          durationMs,
          exitCode: 0,
          progressPct: 100,
          excerpt: 'All test suites passed with zero regressions'
        }
      };
    }
  }
];

/**
 * Seeds a realistic multi-tenant / multi-group / multi-owner demo workspace and optionally
 * streams live hash-chained Number One events at a configurable cadence for real-time SSE previews.
 */
export class BridgeStreamSimulator {
  private readonly engine: BridgeEngine;
  private timer: NodeJS.Timeout | null = null;
  private tick = 0;
  private intervalMs = 2200;

  constructor(engine: BridgeEngine) {
    this.engine = engine;
  }

  public isRunning(): boolean {
    return this.timer !== null;
  }

  public async seedDemoTopologyIfEmpty(): Promise<{ seeded: boolean }> {
    if (Object.keys(this.engine.projection.tenants).length > 0) {
      return { seeded: false };
    }

    // Register demo principals across the entire RBAC hierarchy
    const principals = [
      { principalId: 'user:raul', displayName: 'Raul Astudillo', kind: 'human' as const },
      { principalId: 'user:elena', displayName: 'Elena Vance', kind: 'human' as const },
      { principalId: 'user:maya', displayName: 'Maya Lin', kind: 'human' as const },
      { principalId: 'user:sam', displayName: 'Sam Rivera', kind: 'human' as const },
      { principalId: 'user:liam', displayName: 'Liam O’Connor', kind: 'human' as const },
      { principalId: 'svc:ci-shipper', displayName: 'CI Stream Shipper', kind: 'service' as const }
    ];
    for (const p of principals) {
      await this.engine.registerPrincipal(SYSTEM_ADMIN, p);
    }

    // Tenant 1: Starfleet Engineering (Tenant Owner: user:raul)
    const { tenant: starfleet } = await this.engine.createTenant(SYSTEM_ADMIN, {
      slug: 'starfleet-engineering',
      name: 'Starfleet Engineering',
      description: 'Core Number One runtime, Bridge control plane, and security governance.',
      ownerId: 'user:raul'
    });
    await this.engine.grantTenantRole(SYSTEM_ADMIN, starfleet.tenantId, 'user:elena', 'member');
    await this.engine.grantTenantRole(SYSTEM_ADMIN, starfleet.tenantId, 'user:maya', 'member');
    await this.engine.grantTenantRole(SYSTEM_ADMIN, starfleet.tenantId, 'user:liam', 'member');

    // Group 1A: Core Platform (Group Owner: user:raul, Collaborator: user:maya, Reader: user:liam)
    const { group: corePlatform } = await this.engine.createGroup(SYSTEM_ADMIN, starfleet.tenantId, {
      slug: 'core-platform',
      name: 'Core Platform',
      description: 'Primary Number One CLI, Bridge server, and VectorUX frontend.',
      ownerId: 'user:raul'
    });
    await this.engine.grantGroupRole(SYSTEM_ADMIN, corePlatform.groupId, 'user:maya', 'collaborator');
    await this.engine.grantGroupRole(SYSTEM_ADMIN, corePlatform.groupId, 'user:liam', 'reader');

    const { repo: repoN1 } = await this.engine.registerRepo(SYSTEM_ADMIN, corePlatform.groupId, {
      slug: 'numberone',
      name: 'numberone',
      description: 'Harness-agnostic event-sourced workspace curator & System of Record.',
      ownerId: 'user:raul',
      remoteUrl: 'https://github.com/Shadow-Software-Platform/numberone',
      defaultBranch: 'master',
      tags: ['core', 'cli', 'mcp']
    });
    await this.engine.grantRepoRole(SYSTEM_ADMIN, repoN1.repoId, 'user:sam', 'reader');

    const { repo: repoBridge } = await this.engine.registerRepo(SYSTEM_ADMIN, corePlatform.groupId, {
      slug: 'numberone-bridge',
      name: 'numberone-bridge',
      description: 'Non-blocking event-sourced SSE aggregation bridge.',
      ownerId: 'user:maya',
      remoteUrl: 'https://github.com/Shadow-Software-Platform/numberone-bridge',
      defaultBranch: 'master',
      tags: ['bridge', 'sse', 'cqrs']
    });
    await this.engine.grantRepoRole(SYSTEM_ADMIN, repoBridge.repoId, 'user:liam', 'reader');

    const { repo: repoVector } = await this.engine.registerRepo(SYSTEM_ADMIN, corePlatform.groupId, {
      slug: 'vector-ux',
      name: 'vector-ux',
      description: 'Next-generation realtime telemetry interface for Number One Bridge.',
      ownerId: 'user:raul',
      defaultBranch: 'main',
      tags: ['ui', 'vectorux', 'sse']
    });

    // Group 1B: Security & Governance (Group Owner: user:elena, Collaborator: user:maya, Reader: user:liam)
    const { group: secGov } = await this.engine.createGroup(SYSTEM_ADMIN, starfleet.tenantId, {
      slug: 'security-governance',
      name: 'Security & Governance',
      description: 'DevSecOps guardrails, policy enforcement, and cryptographic audit trails.',
      ownerId: 'user:elena'
    });
    await this.engine.grantGroupRole(SYSTEM_ADMIN, secGov.groupId, 'user:maya', 'collaborator');
    await this.engine.grantGroupRole(SYSTEM_ADMIN, secGov.groupId, 'user:liam', 'reader');

    const { repo: repoPolicy } = await this.engine.registerRepo(SYSTEM_ADMIN, secGov.groupId, {
      slug: 'policy-guard',
      name: 'policy-guard',
      description: 'L1/L2/L3 authoritative policy gate engine.',
      ownerId: 'user:elena',
      defaultBranch: 'main',
      tags: ['security', 'opa', 'directives']
    });
    await this.engine.grantRepoRole(SYSTEM_ADMIN, repoPolicy.repoId, 'user:sam', 'reader');

    // Tenant 2: Robotics Academy (Tenant Owner: user:elena)
    const { tenant: robotics } = await this.engine.createTenant(SYSTEM_ADMIN, {
      slug: 'robotics-academy',
      name: 'Robotics Academy',
      description: 'Student STEM telemetry streams and autonomous rover arenas.',
      ownerId: 'user:elena'
    });

    const { group: rovers } = await this.engine.createGroup(SYSTEM_ADMIN, robotics.tenantId, {
      slug: 'autonomous-rovers',
      name: 'Autonomous Rovers',
      description: 'Safety-gated rover navigation and aerodynamics flight lab.',
      ownerId: 'user:maya'
    });
    await this.engine.grantGroupRole(SYSTEM_ADMIN, rovers.groupId, 'user:sam', 'collaborator');
    await this.engine.grantGroupRole(SYSTEM_ADMIN, rovers.groupId, 'user:liam', 'reader');

    const { repo: repoRover } = await this.engine.registerRepo(SYSTEM_ADMIN, rovers.groupId, {
      slug: 'robohawks-arena',
      name: 'robohawks-arena',
      description: 'Autonomous rover L2 laser safety gate simulation stream.',
      ownerId: 'user:sam',
      defaultBranch: 'main',
      tags: ['robotics', 'stem', 'threejs']
    });

    const { repo: repoGlider } = await this.engine.registerRepo(SYSTEM_ADMIN, rovers.groupId, {
      slug: 'science-fair-glider',
      name: 'science-fair-glider',
      description: 'Paper glider aerodynamics experiment notebook stream.',
      ownerId: 'user:maya',
      defaultBranch: 'main',
      tags: ['science-fair', 'telemetry']
    });

    // Seed initial baseline Number One events across all 6 streams so sparklines & KPIs render immediately
    const initialRepos = [repoN1, repoBridge, repoVector, repoPolicy, repoRover, repoGlider];
    for (const r of initialRepos) {
      await this.emitBurstForRepo(r.repoId, r.name, 4);
    }

    // Seed a deterministic 3-hop Agent -> Subtask -> Subprocess lineage on numberone
    const baseMs = Date.now();
    await this.engine.ingestStreamEvents(SYSTEM_ADMIN, repoN1.repoId, {
      events: [
        {
          timestamp: new Date(baseMs - 140).toISOString(),
          type: 'harness.switched',
          harness: 'claude-code',
          actor: { kind: 'ai-agent', id: 'agent-n1-lead', name: 'n1-lead' },
          sessionId: 'sim-lineage-n1',
          correlationId: 'task-n1-root',
          summary: '[n1-lead] Started root workflow: Release readiness & bridge propagation',
          tags: ['agent', 'task-stream', 'workflow'],
          affectedPaths: ['src/'],
          payload: {
            agent: {
              id: 'agent-n1-lead',
              name: 'n1-lead',
              role: 'orchestrator',
              kind: 'harness',
              harness: 'claude-code',
              status: 'running',
              rootAgentId: 'agent-n1-lead',
              taskStreamId: 'task-n1-root'
            },
            taskStream: {
              id: 'task-n1-root',
              title: 'Release readiness & bridge propagation',
              kind: 'workflow',
              phase: 'progress',
              status: 'running',
              agentId: 'agent-n1-lead',
              agentName: 'n1-lead',
              agentRole: 'orchestrator',
              rootTaskStreamId: 'task-n1-root',
              progressPct: 60
            },
            enrichment: {
              applied: true,
              sourceSeq: 4,
              digest: 'sha256-seed-enrichment-0001',
              lessonsCount: 5,
              directivesCount: 2
            }
          }
        },
        {
          timestamp: new Date(baseMs - 95).toISOString(),
          type: 'exec.started',
          harness: 'antigravity',
          actor: { kind: 'ai-agent', id: 'agent-n1-auditor', name: 'bridge-auditor' },
          sessionId: 'sim-lineage-n1',
          correlationId: 'task-n1-sub-audit',
          summary: '[bridge-auditor] Running subtask: Verify SSE history & RBAC invariants',
          tags: ['exec', 'agent', 'task-stream', 'subagent'],
          affectedPaths: ['src/sse/sse-hub.ts'],
          payload: {
            command: 'n1 spawn --agent bridge-auditor -- npm run test:security',
            pid: 24108,
            agent: {
              id: 'agent-n1-auditor',
              name: 'bridge-auditor',
              role: 'security-specialist',
              kind: 'subagent',
              harness: 'antigravity',
              status: 'running',
              parentAgentId: 'agent-n1-lead',
              rootAgentId: 'agent-n1-lead',
              taskStreamId: 'task-n1-sub-audit',
              parentTaskStreamId: 'task-n1-root',
              pid: 24108
            },
            taskStream: {
              id: 'task-n1-sub-audit',
              title: 'Verify SSE history & RBAC invariants',
              kind: 'subagent',
              phase: 'progress',
              status: 'running',
              agentId: 'agent-n1-auditor',
              agentName: 'bridge-auditor',
              agentRole: 'security-specialist',
              parentTaskStreamId: 'task-n1-root',
              parentAgentId: 'agent-n1-lead',
              rootTaskStreamId: 'task-n1-root',
              command: 'n1 spawn --agent bridge-auditor -- npm run test:security',
              pid: 24108,
              progressPct: 75,
              excerpt: 'Verifying tenant isolation across historical SSE replay'
            },
            enrichment: {
              applied: true,
              sourceSeq: 5,
              digest: 'sha256-seed-enrichment-0002',
              lessonsCount: 5,
              directivesCount: 2
            }
          }
        },
        {
          timestamp: new Date(baseMs - 45).toISOString(),
          type: 'exec.completed',
          harness: 'cli',
          actor: { kind: 'human', id: 'subproc-vitest', name: 'vitest-runner' },
          sessionId: 'sim-lineage-n1',
          correlationId: 'task-n1-proc-vitest',
          summary: '[vitest-runner] Completed subprocess (412ms): npx vitest run',
          tags: ['exec', 'agent', 'task-stream', 'subprocess', 'success'],
          affectedPaths: ['tests/'],
          payload: {
            command: 'npx vitest run tests/rbac-and-domain.test.ts',
            pid: 24144,
            exitCode: 0,
            durationMs: 412,
            agent: {
              id: 'subproc-vitest',
              name: 'vitest-runner',
              role: 'subprocess',
              kind: 'subprocess',
              harness: 'cli',
              status: 'completed',
              parentAgentId: 'agent-n1-auditor',
              rootAgentId: 'agent-n1-lead',
              taskStreamId: 'task-n1-proc-vitest',
              parentTaskStreamId: 'task-n1-sub-audit',
              pid: 24144,
              exitCode: 0
            },
            taskStream: {
              id: 'task-n1-proc-vitest',
              title: 'Run RBAC & domain unit suite',
              kind: 'subprocess',
              phase: 'complete',
              status: 'completed',
              agentId: 'subproc-vitest',
              agentName: 'vitest-runner',
              agentRole: 'subprocess',
              parentTaskStreamId: 'task-n1-sub-audit',
              parentAgentId: 'agent-n1-auditor',
              rootTaskStreamId: 'task-n1-root',
              command: 'npx vitest run tests/rbac-and-domain.test.ts',
              pid: 24144,
              durationMs: 412,
              exitCode: 0,
              progressPct: 100,
              excerpt: 'Passed 12/12 assertions'
            }
          }
        }
      ]
    });

    return { seeded: true };
  }

  public start(intervalMs = 2200): void {
    this.intervalMs = Math.max(400, intervalMs);
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.emitNextEvent().catch(() => {
        // Non-fatal simulation tick
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async emitBurst(count = 6): Promise<number> {
    const activeRepos = Object.values(this.engine.projection.repos).filter(
      (r) => r.status === 'active'
    );
    if (activeRepos.length === 0) return 0;

    let emitted = 0;
    const bounded = Math.min(40, Math.max(1, count));
    const baseTick = this.tick;
    for (let i = 0; i < bounded; i++) {
      const repo = activeRepos[(baseTick + i) % activeRepos.length]!;
      await this.emitBurstForRepo(repo.repoId, repo.name, 1);
      emitted++;
    }
    return emitted;
  }

  private async emitNextEvent(): Promise<void> {
    const activeRepos = Object.values(this.engine.projection.repos).filter(
      (r) => r.status === 'active'
    );
    if (activeRepos.length === 0) return;
    const repo = activeRepos[this.tick % activeRepos.length]!;
    await this.emitBurstForRepo(repo.repoId, repo.name, 1);
  }

  private async emitBurstForRepo(repoId: string, repoName: string, count: number): Promise<void> {
    const batch = [];
    const nowMs = Date.now();
    for (let i = 0; i < count; i++) {
      this.tick++;
      const tpl = TEMPLATES[this.tick % TEMPLATES.length]!;
      // Simulate realistic distributed agent-to-bridge transit latency (24ms - 390ms)
      const baseLat =
        tpl.type === 'sync.pushed' || tpl.type === 'crew.consensus'
          ? 165
          : tpl.type.startsWith('chat.') || tpl.type === 'lesson.captured'
            ? 110
            : tpl.type === 'exec.completed'
              ? 140
              : 32;
      const jitter = ((this.tick * 67 + i * 97) % 190);
      const simulatedLatencyMs = Math.min(440, baseLat + jitter);
      batch.push({
        timestamp: new Date(nowMs - simulatedLatencyMs).toISOString(),
        type: tpl.type,
        summary: tpl.summary(repoName, this.tick),
        actor: {
          kind: tpl.actorKind,
          id: tpl.actorKind === 'human' ? 'user:maya' : `${tpl.actorKind}:${tpl.harness}`,
          name: tpl.harness
        },
        harness: tpl.harness,
        sessionId: `sim-session-${repoId.slice(-6)}-${Math.floor(this.tick / 12)}`,
        tags: tpl.tags,
        affectedPaths: tpl.paths,
        payload: tpl.buildPayload(repoName, this.tick)
      });
    }
    await this.engine.ingestStreamEvents(SYSTEM_ADMIN, repoId, { events: batch });
  }
}
