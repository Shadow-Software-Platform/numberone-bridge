import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import {
  listSavedBridgeCredentials,
  normalizeBridgeCredentialUrl,
  performCliBridgeLogin,
  readBridgeCredentials,
  removeBridgeCredential,
  resolveSavedBridgeCredential,
  saveBridgeCredential
} from '../src/runtime/cli-credentials.js';
import { CliAuthManager, normalizeCliUserCode } from '../src/server/cli-auth.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractCookies(res: Response): string {
  const headers = res.headers as unknown as { getSetCookie?: () => string[] };
  const list =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  return list
    .map((line) => line.split(';')[0]?.trim())
    .filter((pair): pair is string => Boolean(pair && pair.includes('=')))
    .join('; ');
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('CLI Device-Code Login, Headless Exchange, Token Revocation & ~/.numberone/credentials.json', () => {
  it('validates user code normalization, URL normalization, atomic 0600 credential storage, and symlink rejection', async () => {
    expect(normalizeCliUserCode('ab23cd45')).toBe('AB23-CD45');
    expect(normalizeCliUserCode(' ab23-cd45 ')).toBe('AB23-CD45');
    expect(normalizeCliUserCode('0000-1111')).toBeNull(); // ambiguous 0/1 excluded
    expect(normalizeCliUserCode('SHORT')).toBeNull();

    expect(normalizeBridgeCredentialUrl('http://192.168.1.50:8080///')).toBe('http://192.168.1.50:8080');
    expect(normalizeBridgeCredentialUrl('https://bridge.example.com:443/sub/')).toBe('https://bridge.example.com/sub');
    expect(normalizeBridgeCredentialUrl('http://user:pass@127.0.0.1:8080')).toBeNull();
    expect(normalizeBridgeCredentialUrl('ftp://example.com')).toBeNull();

    const profileDir = await makeTempDir('n1b-creds-');
    const saved = await saveBridgeCredential(
      {
        bridgeUrl: 'http://127.0.0.1:8080/',
        token: 'n1b_test_secret_token_value',
        tokenId: 'tok_01TEST',
        label: 'n1-cli:devbox',
        principalId: 'user:onimurasame@gmail.com',
        displayName: 'Oni',
        email: 'onimurasame@gmail.com',
        isSystemAdmin: true,
        authMethod: 'cli_browser_local_password',
        allowPrivateHosts: true
      },
      { profileDir }
    );
    expect(saved.isDefault).toBe(true);
    expect(saved.entry.bridgeUrl).toBe('http://127.0.0.1:8080');

    if (process.platform !== 'win32') {
      const st = await fsp.stat(saved.filePath);
      expect(st.mode & 0o777).toBe(0o600);
    }

    const listed = await listSavedBridgeCredentials({ profileDir });
    expect(listed.defaultBridgeUrl).toBe('http://127.0.0.1:8080');
    expect(listed.entries).toHaveLength(1);
    expect('token' in listed.entries[0]!).toBe(false);
    expect(listed.entries[0]!.principalId).toBe('user:onimurasame@gmail.com');

    const resolved = await resolveSavedBridgeCredential({
      profileDir,
      env: {}
    });
    expect(resolved.source).toBe('credentials');
    expect(resolved.bridgeUrl).toBe('http://127.0.0.1:8080');
    expect(resolved.token).toBe('n1b_test_secret_token_value');

    // Symlink attack refusal
    const symDir = await makeTempDir('n1b-sym-');
    const targetFile = path.join(symDir, 'real.json');
    await fsp.writeFile(targetFile, '{}', 'utf8');
    await fsp.symlink(targetFile, path.join(symDir, 'credentials.json'));
    expect(await readBridgeCredentials({ profileDir: symDir })).toBeNull();
    await expect(
      saveBridgeCredential(
        { bridgeUrl: 'http://127.0.0.1:8080', token: 'n1b_sym_test' },
        { profileDir: symDir }
      )
    ).rejects.toThrow(/symlink/i);

    const removed = await removeBridgeCredential('http://127.0.0.1:8080/', { profileDir });
    expect(removed.removed).toHaveLength(1);
    expect((await resolveSavedBridgeCredential({ profileDir, env: {} })).token).toBeUndefined();
  });

  it('completes browser-approved CLI login (single-use handoff, pollSecret defense, CSRF guard, denial, expiry, and token revocation)', async () => {
    const dataDir = await makeTempDir('n1b-cliauth-data-');
    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        allowDevHeaderAuth: false,
        localAuth: {
          adminEmails: ['onimurasame@gmail.com'],
          adminPassword: 'strong-local-password'
        }
      },
      cliAuth: new CliAuthManager({ ttlSeconds: 60, pollIntervalMs: 100 })
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // Verify /api/v1/auth/status advertises cliAuth
    const authStatus = (await fetch(`${url}/api/v1/auth/status`).then((r) => r.json())) as {
      methods: { cliAuth: { enabled: boolean; startUrl: string } };
    };
    expect(authStatus.methods.cliAuth.enabled).toBe(true);
    expect(authStatus.methods.cliAuth.startUrl).toBe('/api/v1/auth/cli/start');

    // Sign in browser session via Local Auth
    const loginRes = await fetch(`${url}/api/v1/auth/local/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ email: 'onimurasame@gmail.com', password: 'strong-local-password' })
    });
    expect(loginRes.status).toBe(200);
    const adminCookie = extractCookies(loginRes);

    // 1. Start CLI auth request
    const startRes = await fetch(`${url}/api/v1/auth/cli/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client: 'numberone-cli',
        hostname: 'dev-laptop',
        deviceName: 'n1 on dev-laptop'
      })
    });
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as {
      requestId: string;
      pollSecret: string;
      userCode: string;
      verificationUrl: string;
    };
    expect(started.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(started.verificationUrl).toBe(`${url}/?cliAuth=${encodeURIComponent(started.userCode)}`);

    // 2. Wrong pollSecret must be rejected (401)
    const badPoll = await fetch(`${url}/api/v1/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: started.requestId, pollSecret: 'wrong-secret' })
    });
    expect(badPoll.status).toBe(401);

    // 3. Valid poll while pending returns 202
    const pendingPoll = await fetch(`${url}/api/v1/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: started.requestId, pollSecret: started.pollSecret })
    });
    expect(pendingPoll.status).toBe(202);

    // 4. Inspect pending summary requires authentication
    expect((await fetch(`${url}/api/v1/auth/cli/pending/${started.userCode}`)).status).toBe(401);
    const pendingRes = await fetch(`${url}/api/v1/auth/cli/pending/${started.userCode}`, {
      headers: { Cookie: adminCookie }
    });
    expect(pendingRes.status).toBe(200);
    const pendingJson = (await pendingRes.json()) as {
      pending: { userCode: string; hostname: string; status: string };
    };
    expect(pendingJson.pending.hostname).toBe('dev-laptop');
    expect(pendingJson.pending.status).toBe('pending');
    expect(JSON.stringify(pendingJson)).not.toContain(started.pollSecret);

    // 5. Cross-origin CSRF attack on /approve is rejected (403)
    const csrfApprove = await fetch(`${url}/api/v1/auth/cli/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: 'https://evil.example' },
      body: JSON.stringify({ userCode: started.userCode })
    });
    expect(csrfApprove.status).toBe(403);

    // 6. Legitimate browser approval mints event-sourced token without exposing rawToken to browser
    const approveRes = await fetch(`${url}/api/v1/auth/cli/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: url },
      body: JSON.stringify({ userCode: started.userCode, label: 'n1-cli:dev-laptop' })
    });
    expect(approveRes.status).toBe(200);
    const approvedJson = (await approveRes.json()) as {
      ok: boolean;
      tokenId: string;
      rawToken?: string;
    };
    expect(approvedJson.ok).toBe(true);
    expect(approvedJson.tokenId).toMatch(/^tok_/);
    expect(approvedJson.rawToken).toBeUndefined();

    // 7. CLI polls once -> receives raw token and authenticates /api/v1/me as system_admin
    const deliveredRes = await fetch(`${url}/api/v1/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: started.requestId, pollSecret: started.pollSecret })
    });
    expect(deliveredRes.status).toBe(200);
    const delivered = (await deliveredRes.json()) as {
      status: string;
      token: string;
      tokenId: string;
      actor: { principalId: string; isSystemAdmin: boolean };
    };
    expect(delivered.status).toBe('approved');
    expect(delivered.token.startsWith('n1b_')).toBe(true);
    expect(delivered.actor.principalId).toBe('user:onimurasame@gmail.com');
    expect(delivered.actor.isSystemAdmin).toBe(true);

    // 8. Second poll MUST fail with 410 CLI_AUTH_CONSUMED (single-use handoff!)
    const replayPoll = await fetch(`${url}/api/v1/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: started.requestId, pollSecret: started.pollSecret })
    });
    expect(replayPoll.status).toBe(410);
    const replayJson = (await replayPoll.json()) as { error: { code: string } };
    expect(replayJson.error.code).toBe('CLI_AUTH_CONSUMED');

    // 9. Minted token works on /api/v1/me and appears in GET /api/v1/tokens (without tokenHash)
    const meRes = await fetch(`${url}/api/v1/me`, {
      headers: { Authorization: `Bearer ${delivered.token}` }
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as { actor: { principalId: string; isSystemAdmin: boolean } };
    expect(meJson.actor.isSystemAdmin).toBe(true);

    const tokensRes = await fetch(`${url}/api/v1/tokens`, {
      headers: { Authorization: `Bearer ${delivered.token}` }
    });
    expect(tokensRes.status).toBe(200);
    const tokensJson = (await tokensRes.json()) as { tokens: Array<{ tokenId: string; tokenHash?: string }> };
    expect(tokensJson.tokens.some((t) => t.tokenId === delivered.tokenId)).toBe(true);
    expect(tokensJson.tokens.every((t) => t.tokenHash === undefined)).toBe(true);

    // 10. Revoking the token via DELETE /api/v1/tokens/:tokenId invalidates it immediately
    const revokeRes = await fetch(`${url}/api/v1/tokens/${encodeURIComponent(delivered.tokenId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${delivered.token}` }
    });
    expect(revokeRes.status).toBe(200);
    expect(
      (await fetch(`${url}/api/v1/me`, { headers: { Authorization: `Bearer ${delivered.token}` } })).status
    ).toBe(401);

    // 11. Denial flow returns 403 CLI_AUTH_DENIED to polling CLI
    const start2 = (await fetch(`${url}/api/v1/auth/cli/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client: 'n1' })
    }).then((r) => r.json())) as { requestId: string; pollSecret: string; userCode: string };
    const denyRes = await fetch(`${url}/api/v1/auth/cli/deny`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: url },
      body: JSON.stringify({ userCode: start2.userCode })
    });
    expect(denyRes.status).toBe(200);
    const deniedPoll = await fetch(`${url}/api/v1/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: start2.requestId, pollSecret: start2.pollSecret })
    });
    expect(deniedPoll.status).toBe(403);
  });

  it('supports headless CLI exchange via Portable Device Security Key & Local Password, plus n1-bridge login/whoami/logout/connect without --token', async () => {
    const dataDir = await makeTempDir('n1b-cliex-data-');
    const profileDir = await makeTempDir('n1b-cliex-prof-');
    const wsDir = await makeTempDir('n1b-cliex-ws-');

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        allowDevHeaderAuth: false,
        localAuth: {
          adminEmails: ['onimurasame@gmail.com'],
          adminPassword: 'headless-admin-password'
        }
      },
      cliAuth: new CliAuthManager({ ttlSeconds: 60, pollIntervalMs: 100 })
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // Sign in via local auth and create a portable Device Security Key file
    const loginRes = await fetch(`${url}/api/v1/auth/local/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ email: 'onimurasame@gmail.com', password: 'headless-admin-password' })
    });
    const adminCookie = extractCookies(loginRes);

    const devKeyRes = (await fetch(`${url}/api/v1/auth/device-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: url },
      body: JSON.stringify({ deviceName: 'Portable CLI Key', keyType: 'secret_key' })
    }).then((r) => r.json())) as { rawDeviceKey: string; deviceKey: { keyId: string } };
    expect(devKeyRes.rawDeviceKey.startsWith('n1b_dkey_')).toBe(true);

    const keyFile = path.join(profileDir, 'portable.n1b-device-key.json');
    await fsp.writeFile(
      keyFile,
      JSON.stringify({ schemaVersion: 1, keyId: devKeyRes.deviceKey.keyId, deviceKey: devKeyRes.rawDeviceKey }),
      { mode: 0o600 }
    );

    // 1. Programmatic performCliBridgeLogin with --key-file (zero browser, zero manual token!)
    const cliLogin = await performCliBridgeLogin({
      bridgeUrl: url,
      keyFilePath: keyFile,
      label: 'portable-key-cli',
      profileDir,
      setDefault: true
    });
    expect(cliLogin.principalId).toBe('user:onimurasame@gmail.com');
    expect(cliLogin.isSystemAdmin).toBe(true);
    expect(cliLogin.tokenId).toMatch(/^tok_/);

    // 2. Non-admin RBAC isolation on DELETE /api/v1/tokens/:tokenId
    const bobAdd = await fetch(`${url}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: url },
      body: JSON.stringify({
        displayName: 'Bob',
        email: 'bob@example.com',
        password: 'bob-password-123'
      })
    });
    expect(bobAdd.status).toBe(201);

    const bobExchange = (await fetch(`${url}/api/v1/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bob@example.com', password: 'bob-password-123', label: 'bob-cli' })
    }).then((r) => r.json())) as { token: string; tokenId: string };
    expect(bobExchange.token.startsWith('n1b_')).toBe(true);

    // Bob cannot revoke admin's CLI token
    const forbiddenRevoke = await fetch(`${url}/api/v1/tokens/${encodeURIComponent(cliLogin.tokenId!)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${bobExchange.token}` }
    });
    expect(forbiddenRevoke.status).toBe(403);

    // 3. End-to-end CLI subprocess tests: whoami + connect --once WITHOUT --token + logout --revoke
    const cliDist = path.resolve(process.cwd(), 'dist/cli.js');
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, N1_PROFILE_DIR: profileDir };
    delete cleanEnv.BRIDGE_TOKEN;
    delete cleanEnv.N1_BRIDGE_TOKEN;
    delete cleanEnv.BRIDGE_URL;
    delete cleanEnv.N1_BRIDGE_URL;

    const whoamiOut = await execFileAsync(process.execPath, [cliDist, 'whoami', '--json'], {
      env: cleanEnv
    });
    const whoamiJson = JSON.parse(whoamiOut.stdout) as {
      authenticated: boolean;
      authSource: string;
      actor: { principalId: string };
    };
    expect(whoamiJson.authenticated).toBe(true);
    expect(whoamiJson.authSource).toBe('credentials');
    expect(whoamiJson.actor.principalId).toBe('user:onimurasame@gmail.com');

    // Provision a tenant/group/repo and run `n1-bridge connect --once` with ZERO --token or --bridge-url!
    const tenantRes = (await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: url },
      body: JSON.stringify({ slug: 'cli-org', name: 'CLI Org' })
    }).then((r) => r.json())) as { tenant: { tenantId: string } };
    const groupRes = (await fetch(`${url}/api/v1/tenants/${tenantRes.tenant.tenantId}/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: url },
      body: JSON.stringify({ slug: 'core', name: 'Core' })
    }).then((r) => r.json())) as { group: { groupId: string } };
    const repoRes = (await fetch(`${url}/api/v1/groups/${groupRes.group.groupId}/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: url },
      body: JSON.stringify({ slug: 'demo-ws', name: 'Demo WS' })
    }).then((r) => r.json())) as { repo: { repoId: string } };

    const eventsDir = path.join(wsDir, '.numberone', 'stream', 'events');
    await fsp.mkdir(eventsDir, { recursive: true });
    // Create one canonical workspace event
    const { computeNumberOneEventHash } = await import('../src/domain/commands.js');
    const baseEv = {
      schemaVersion: 1 as const,
      id: '01JCLIAUTH0000000000000001',
      seq: 1,
      timestamp: new Date().toISOString(),
      type: 'lesson.captured' as const,
      actor: { kind: 'human' as const, id: 'user:onimurasame@gmail.com' },
      harness: 'cli',
      sessionId: 'sess-cli-auth',
      summary: 'Connected without manual Bridge token',
      tags: ['cli-auth'],
      affectedPaths: [],
      payload: { lesson: 'Saved credentials survive updates' },
      blobs: [],
      prevHash: '0'.repeat(64)
    };
    const fullEv = { ...baseEv, hash: computeNumberOneEventHash(baseEv) };
    await fsp.writeFile(
      path.join(eventsDir, `000001-${fullEv.id}.json`),
      JSON.stringify(fullEv, null, 2),
      'utf8'
    );

    const connectOut = await execFileAsync(
      process.execPath,
      [cliDist, 'connect', '--workspace', wsDir, '--repo-id', repoRes.repo.repoId, '--once'],
      { env: cleanEnv }
    );
    const jsonStart = connectOut.stdout.indexOf('{');
    expect(jsonStart).toBeGreaterThanOrEqual(0);
    const connectJson = JSON.parse(connectOut.stdout.slice(jsonStart)) as { acceptedCount: number };
    expect(connectJson.acceptedCount).toBe(1);

    // 4. `n1-bridge logout` removes credentials AND revokes the minted token on Bridge
    const logoutOut = await execFileAsync(process.execPath, [cliDist, 'logout', '--json'], {
      env: cleanEnv
    });
    const logoutJson = JSON.parse(logoutOut.stdout) as {
      removedBridges: string[];
      revokedTokenIds: string[];
    };
    expect(logoutJson.removedBridges).toEqual([url]);
    expect(logoutJson.revokedTokenIds).toEqual([cliLogin.tokenId]);

    // 5. Verify Linux Antigravity watcher installer syntax & auto-discovery of ~/.numberone/credentials.json
    const installerPath = path.resolve(process.cwd(), 'deploy/linux/install-antigravity-watcher.sh');
    await execFileAsync('bash', ['-n', installerPath]);
    const installerText = await fsp.readFile(installerPath, 'utf8');
    expect(installerText).toContain('credentials.json');
    expect(installerText).toContain('N1_PROFILE_DIR');
  });
});
