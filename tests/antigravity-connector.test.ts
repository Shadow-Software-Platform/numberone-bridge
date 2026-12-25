import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntigravityChatConnector,
  extractConversationId,
  parseAntigravityTranscriptLine
} from '../src/connector/antigravity-connector.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { renderAntigravityWatcherSystemdUnit } from '../src/runtime/service-templates.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AntigravityChatConnector (Antigravity transcript.jsonl -> Number One Bridge)', () => {
  it('extracts conversation IDs and parses user, thinking, assistant, tool, and error turns with secret redaction', () => {
    const brainRoot = '/home/dev/.gemini/antigravity/brain';
    const nested = '/home/dev/.gemini/antigravity/brain/v1/default/conv-abc-123/.system_generated/logs/transcript.jsonl';
    expect(extractConversationId(nested, brainRoot)).toBe('conv-abc-123');

    const flat = '/home/dev/.gemini/antigravity/brain/conv-flat-99/transcript.jsonl';
    expect(extractConversationId(flat, brainRoot)).toBe('conv-flat-99');

    const userEvent = parseAntigravityTranscriptLine(
      JSON.stringify({
        role: 'user',
        content: 'Deploy with token n1b_supersecretvalue1234567890abcdef and ghp_abcdefghijklmnopqrstuvwxyz1234',
        timestamp: '2026-12-01T18:00:00Z'
      }),
      {
        conversationId: 'conv-abc-123',
        lineNumber: 1,
        transcriptPath: nested,
        defaultHumanId: 'user:onimurasame',
        defaultHumanName: 'onimurasame'
      }
    );
    expect(userEvent).not.toBeNull();
    expect(userEvent!.type).toBe('chat.turn');
    expect(userEvent!.harness).toBe('antigravity');
    expect(userEvent!.actor).toEqual({ kind: 'human', id: 'user:onimurasame', name: 'onimurasame' });
    expect(userEvent!.summary).toContain('[REDACTED:BRIDGE_TOKEN]');
    expect(userEvent!.summary).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(userEvent!.summary).not.toContain('n1b_supersecretvalue');
    expect(userEvent!.summary).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');

    const thinkEvent = parseAntigravityTranscriptLine(
      JSON.stringify({
        type: 'thinking',
        thought: 'Inspecting systemd unit directives before deploying.'
      }),
      { conversationId: 'conv-abc-123', lineNumber: 2, transcriptPath: nested }
    );
    expect(thinkEvent!.type).toBe('chat.thinking');
    expect(thinkEvent!.actor.kind).toBe('ai-agent');

    const failEvent = parseAntigravityTranscriptLine(
      JSON.stringify({
        role: 'tool',
        toolName: 'run_command',
        isError: true,
        error: 'Command failed with exit code 1',
        TargetFile: 'deploy/linux/install-linux-service.sh'
      }),
      { conversationId: 'conv-abc-123', lineNumber: 3, transcriptPath: nested }
    );
    expect(failEvent!.type).toBe('attempt.failed');
    expect(failEvent!.actor.id).toBe('tool:run_command');
    expect(failEvent!.affectedPaths).toContain('deploy/linux/install-linux-service.sh');
  });

  it('tails transcripts incrementally, buffers partial lines, persists checkpoints across restarts, and verifies Bridge chain', async () => {
    const bridgeDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-data-'));
    const brainDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-brain-'));
    const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-state-'));
    tempDirs.push(bridgeDataDir, brainDir, stateDir);

    const stateFile = path.join(stateDir, 'antigravity-watcher-state.json');
    const logsDir = path.join(brainDir, 'conv-001', '.system_generated', 'logs');
    await fsp.mkdir(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript.jsonl');
    // Also place transcript_full.jsonl beside transcript.jsonl — connector must NOT double-ingest it
    await fsp.writeFile(
      path.join(logsDir, 'transcript_full.jsonl'),
      JSON.stringify({ role: 'user', content: 'duplicate full copy' }) + '\n',
      'utf8'
    );

    const line1 = JSON.stringify({ role: 'user', content: 'Install Number One Bridge on blacknoah' });
    const line2 = JSON.stringify({ role: 'assistant', content: 'Verified systemd unit and build.' });
    const partialLine3 = '{"role":"user","content":"Connect Shadow Software Platform';
    await fsp.writeFile(transcriptFile, `${line1}\n${line2}\n${partialLine3}`, 'utf8');

    const engine = new BridgeEngine({ dataDir: bridgeDataDir });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'ag-admin-secret' }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, {
      slug: 'shadow-software-platform',
      name: 'Shadow Software Platform',
      ownerId: 'user:onimurasame'
    });
    const { group } = await engine.createGroup(admin, tenant.tenantId, {
      slug: 'antigravity',
      name: 'Antigravity',
      ownerId: 'user:onimurasame'
    });
    const { repo } = await engine.registerRepo(admin, group.groupId, {
      slug: 'antigravity-chats',
      name: 'Antigravity Chats',
      ownerId: 'user:onimurasame'
    });
    const issued = await engine.issueApiToken(admin, {
      principalId: 'user:onimurasame',
      label: 'watcher-test'
    });

    const connector1 = new AntigravityChatConnector({
      brainDirs: [brainDir],
      stateFile,
      defaultHumanId: 'user:onimurasame',
      defaultHumanName: 'onimurasame',
      target: {
        mode: 'http',
        bridgeUrl: url,
        repoId: repo.repoId,
        token: issued.rawToken
      }
    });

    const first = await connector1.syncOnce();
    expect(first.transcriptsScanned).toBe(1);
    expect(first.acceptedCount).toBe(2);
    await connector1.stop();

    // Restart with a fresh connector instance pointing at the same checkpoint file — zero duplicates!
    const connector2 = new AntigravityChatConnector({
      brainDirs: [brainDir],
      stateFile,
      defaultHumanId: 'user:onimurasame',
      defaultHumanName: 'onimurasame',
      target: {
        mode: 'http',
        bridgeUrl: url,
        repoId: repo.repoId,
        token: issued.rawToken
      }
    });

    const noop = await connector2.syncOnce();
    expect(noop.acceptedCount).toBe(0);

    // Complete partial line 3 with its closing JSON and newline
    await fsp.appendFile(transcriptFile, ' tenant"}\n', 'utf8');
    const second = await connector2.syncOnce();
    expect(second.acceptedCount).toBe(1);
    await connector2.stop();

    const view = engine.getRepoView(admin, repo.repoId);
    expect(view.metrics.totalEvents).toBe(3);
    expect(view.metrics.chainIntegrity).toBe('verified');
    expect(view.metrics.harnesses.antigravity?.count).toBe(3);

    const agg = engine.getAggregatedView(admin, { groupBy: 'group' });
    expect(agg.buckets[0]?.label).toBe('Antigravity');
    expect(agg.buckets[0]?.rollup.totalEvents).toBe(3);
  });

  it('supports --from-end, file truncation recovery, and oversized lines without stalling', async () => {
    const bridgeDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-edge-data-'));
    const brainDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-edge-brain-'));
    const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-edge-state-'));
    tempDirs.push(bridgeDataDir, brainDir, stateDir);

    const convDir = path.join(brainDir, 'conv-edge');
    await fsp.mkdir(convDir, { recursive: true });
    const transcriptFile = path.join(convDir, 'transcript.jsonl');
    await fsp.writeFile(
      transcriptFile,
      JSON.stringify({ role: 'user', content: 'Historical message before watcher started' }) + '\n',
      'utf8'
    );

    const engine = new BridgeEngine({ dataDir: bridgeDataDir });
    await engine.start();
    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, { slug: 'edge-org', name: 'Edge Org' });
    const { group } = await engine.createGroup(admin, tenant.tenantId, { slug: 'antigravity', name: 'Antigravity' });
    const { repo } = await engine.registerRepo(admin, group.groupId, { slug: 'chats', name: 'Chats' });

    const connector = new AntigravityChatConnector({
      brainDirs: [brainDir],
      stateFile: path.join(stateDir, 'state.json'),
      fromEnd: true,
      maxReadChunkBytes: 4096,
      target: { mode: 'engine', engine, actor: admin, repoId: repo.repoId }
    });

    // Initial scan skips historical lines because fromEnd=true
    const initial = await connector.syncOnce();
    expect(initial.acceptedCount).toBe(0);

    // Append an oversized line (> 4096 bytes) followed by a normal line — normal line must still be ingested
    const oversized = JSON.stringify({ role: 'tool', content: 'X'.repeat(6000) });
    const normal = JSON.stringify({ role: 'assistant', content: 'Recovered after oversized line' });
    await fsp.appendFile(transcriptFile, `${oversized}\n${normal}\n`, 'utf8');

    const afterOversized = await connector.syncOnce();
    expect(afterOversized.acceptedCount).toBe(1);

    // Truncate/rotate file with a shorter new line — offset resets cleanly
    await fsp.writeFile(
      transcriptFile,
      JSON.stringify({ role: 'user', content: 'Fresh rotated transcript' }) + '\n',
      'utf8'
    );
    const afterTruncate = await connector.syncOnce();
    expect(afterTruncate.acceptedCount).toBe(1);

    await connector.stop();
    await engine.stop();
  });

  it('executes compiled CLI `connect-antigravity --once` and `service print-antigravity-systemd`', async () => {
    const bridgeDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-cli-data-'));
    const brainDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-cli-brain-'));
    const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-cli-state-'));
    tempDirs.push(bridgeDataDir, brainDir, stateDir);

    const logsDir = path.join(brainDir, 'cli-conv-1', '.system_generated', 'logs');
    await fsp.mkdir(logsDir, { recursive: true });
    await fsp.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      JSON.stringify({ role: 'user', content: 'Hello from CLI watcher test' }) + '\n',
      'utf8'
    );

    const engine = new BridgeEngine({ dataDir: bridgeDataDir });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'cli-ag-secret' }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, { slug: 'cli-org', name: 'CLI Org' });
    const { group } = await engine.createGroup(admin, tenant.tenantId, { slug: 'antigravity', name: 'Antigravity' });
    const { repo } = await engine.registerRepo(admin, group.groupId, { slug: 'antigravity-chats', name: 'Antigravity Chats' });

    const cliPath = path.resolve(process.cwd(), 'dist', 'cli.js');
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'connect-antigravity',
      '--once',
      '--bridge-url',
      url,
      '--repo-id',
      repo.repoId,
      '--token',
      'cli-ag-secret',
      '--brain-dir',
      brainDir,
      '--state-file',
      path.join(stateDir, 'cli-state.json')
    ]);

    const parsed = JSON.parse(stdout) as { transcriptsScanned: number; acceptedCount: number };
    expect(parsed.transcriptsScanned).toBe(1);
    expect(parsed.acceptedCount).toBe(1);

    const unit = renderAntigravityWatcherSystemdUnit({
      envFile: '%h/.config/numberone-bridge/antigravity-watcher.env'
    });
    expect(unit).toContain('ExecStart=/usr/local/bin/node /opt/numberone-bridge/dist/cli.js connect-antigravity');
    expect(unit).toContain('WantedBy=default.target');

    const { stdout: printedUnit } = await execFileAsync(process.execPath, [
      cliPath,
      'service',
      'print-antigravity-systemd'
    ]);
    expect(printedUnit).toContain('connect-antigravity');
  });

  it('correlates user input, inference (thinking), and assistant output into promptTrace across ingestion, projection, and REST/SSE', async () => {
    const bridgeDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-pt-data-'));
    const brainDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-pt-brain-'));
    const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-pt-state-'));
    tempDirs.push(bridgeDataDir, brainDir, stateDir);

    const logsDir = path.join(brainDir, 'conv-trace-1', '.system_generated', 'logs');
    await fsp.mkdir(logsDir, { recursive: true });
    await fsp.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ role: 'user', content: 'Explain why Debian 11 NodeSource failed' }),
        JSON.stringify({ type: 'thinking', thought: 'Debian 11 bullseye-security returned 404; official Node 22 tarball requires GLIBC 2.28.' }),
        JSON.stringify({ role: 'assistant', model: 'gemini-2.5-pro', content: 'Install the official Node 22 tarball into /usr/local.' })
      ].join('\n') + '\n',
      'utf8'
    );

    const engine = new BridgeEngine({ dataDir: bridgeDataDir });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'pt-secret' }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, { slug: 'ssp', name: 'Shadow Software Platform' });
    const { group } = await engine.createGroup(admin, tenant.tenantId, { slug: 'antigravity', name: 'Antigravity' });
    const { repo } = await engine.registerRepo(admin, group.groupId, { slug: 'antigravity-chats', name: 'Antigravity Chats' });

    const connector = new AntigravityChatConnector({
      brainDirs: [brainDir],
      stateFile: path.join(stateDir, 'state.json'),
      target: { mode: 'http', bridgeUrl: url, repoId: repo.repoId, token: 'pt-secret' }
    });

    const synced = await connector.syncOnce();
    expect(synced.acceptedCount).toBe(3);
    await connector.stop();

    // Direct lightweight HTTP prompt push without explicit summary + with secret in inference
    const postRes = await fetch(`${url}/api/v1/repos/${repo.repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer pt-secret',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        type: 'chat.turn',
        harness: 'antigravity',
        input: 'Check token ghp_abcdefghijklmnopqrstuvwxyz1234',
        inference: 'Redacting secret before storing prompt trace',
        output: 'Token has been redacted safely.',
        model: 'gemini-2.5-pro',
        latencyMs: 420
      })
    });
    expect(postRes.status).toBe(202);

    const view = engine.getRepoView(admin, repo.repoId);
    expect(view.metrics.totalEvents).toBe(4);
    expect(view.metrics.chainIntegrity).toBe('verified');

    const correlatedAssistant = view.recentEvents[2];
    expect(correlatedAssistant?.promptTrace?.input).toBe('Explain why Debian 11 NodeSource failed');
    expect(correlatedAssistant?.promptTrace?.inference).toContain('official Node 22 tarball');
    expect(correlatedAssistant?.promptTrace?.output).toBe('Install the official Node 22 tarball into /usr/local.');
    expect(correlatedAssistant?.promptTrace?.model).toBe('gemini-2.5-pro');

    const directPrompt = view.recentEvents[3];
    expect(directPrompt?.promptTrace?.input).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(directPrompt?.promptTrace?.input).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');
    expect(directPrompt?.promptTrace?.inference).toBe('Redacting secret before storing prompt trace');
    expect(directPrompt?.promptTrace?.output).toBe('Token has been redacted safely.');
    expect(directPrompt?.promptTrace?.latencyMs).toBe(420);

    // Verify REST /streams/events returns persisted promptTrace
    const listRes = await fetch(`${url}/api/v1/repos/${repo.repoId}/streams/events`, {
      headers: { Authorization: 'Bearer pt-secret' }
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { events: Array<{ payload: { promptTrace?: { input?: string; inference?: string; output?: string } } }> };
    const lastStored = listBody.events[listBody.events.length - 1];
    expect(lastStored?.payload.promptTrace?.output).toBe('Token has been redacted safely.');
  });

  it('discovers canonical transcripts without crawling steps/scratch dirs and batches --from-end checkpoint writes', async () => {
    const bridgeDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-scale-data-'));
    const brainDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-scale-brain-'));
    const stateFile = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-scale-state-')), 'state.json');
    tempDirs.push(bridgeDataDir, brainDir, path.dirname(stateFile));

    // Create 24 conversation dirs with deep noisy steps/ and scratch/ subtrees
    for (let i = 0; i < 24; i++) {
      const convDir = path.join(brainDir, `conv-${i}`);
      const logsDir = path.join(convDir, '.system_generated', 'logs');
      const stepsDir = path.join(convDir, '.system_generated', 'steps', '1');
      const scratchDir = path.join(convDir, 'scratch');
      await Promise.all([
        fsp.mkdir(logsDir, { recursive: true }),
        fsp.mkdir(stepsDir, { recursive: true }),
        fsp.mkdir(scratchDir, { recursive: true })
      ]);
      await fsp.writeFile(
        path.join(logsDir, 'transcript.jsonl'),
        JSON.stringify({ role: 'user', content: `Historical turn ${i}` }) + '\n',
        'utf8'
      );
      // Noise transcript inside scratch/ must NOT be discovered when canonical transcript exists
      await fsp.writeFile(
        path.join(scratchDir, 'transcript.jsonl'),
        JSON.stringify({ role: 'user', content: 'Noise scratch file' }) + '\n',
        'utf8'
      );
    }

    const engine = new BridgeEngine({ dataDir: bridgeDataDir });
    await engine.start();
    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, { slug: 'scale-org', name: 'Scale Org' });
    const { group } = await engine.createGroup(admin, tenant.tenantId, { slug: 'agents', name: 'Agents' });
    const { repo } = await engine.registerRepo(admin, group.groupId, { slug: 'antigravity-chats', name: 'Antigravity Chats' });

    const connector = new AntigravityChatConnector({
      brainDirs: [brainDir],
      stateFile,
      fromEnd: true,
      target: { mode: 'engine', engine, actor: admin, repoId: repo.repoId }
    });

    const first = await connector.syncOnce();
    expect(first.transcriptsScanned).toBe(24);
    expect(first.acceptedCount).toBe(0);

    // Verify all 24 checkpoints persisted in one batched state write
    const persisted = JSON.parse(await fsp.readFile(stateFile, 'utf8')) as { files: Record<string, { offset: number }> };
    expect(Object.keys(persisted.files)).toHaveLength(24);

    // Append one new live turn to conv-0 -> only conv-0 ships
    await fsp.appendFile(
      path.join(brainDir, 'conv-0', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ role: 'assistant', content: 'Live incremental turn after checkpoint' }) + '\n',
      'utf8'
    );
    const second = await connector.syncOnce();
    expect(second.acceptedCount).toBe(1);

    await connector.stop();
    await engine.stop();
  });
});
