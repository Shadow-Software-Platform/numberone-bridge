import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword, isPasswordHash, sanitizePrincipal, verifyPassword } from '../src/core/password.js';
import { redactSecrets } from '../src/core/redactor.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { resolveBridgeServiceConfig } from '../src/runtime/config.js';
import { BridgeHttpServer } from '../src/server/http-server.js';
import { DEVICE_CHALLENGE_COOKIE_NAME, LOCAL_SESSION_COOKIE_NAME } from '../src/server/local-auth.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

async function makeTempDir(prefix = 'n1-bridge-local-auth-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSetCookies(res: Response): string[] {
  const headers = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}

function cookiePairFromSetCookies(setCookies: string[], name: string): string {
  for (const sc of setCookies) {
    const first = sc.split(';')[0]?.trim() ?? '';
    if (first.startsWith(`${name}=`)) {
      return first;
    }
  }
  return '';
}

async function readFirstSseSnapshot(
  url: string,
  headers: Record<string, string>
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const idx = buf.indexOf('\n\n');
      if (idx !== -1) {
        const frames = buf.split('\n\n');
        for (const frame of frames) {
          if (frame.includes('event: snapshot')) {
            const dataLine = frame
              .split('\n')
              .find((line) => line.startsWith('data: '));
            if (dataLine) {
              return JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
            }
          }
        }
      }
    }
  } finally {
    controller.abort();
  }
  throw new Error('Did not receive SSE snapshot frame.');
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('Local Email + Password & Device Security Key Authentication (Zero Cloud)', () => {
  it('hashes and verifies passwords asynchronously via native scrypt and never leaks passwordHash', async () => {
    const hashA = await hashPassword('Correct-Horse-Battery-42!');
    const hashB = await hashPassword('Correct-Horse-Battery-42!');

    expect(isPasswordHash(hashA)).toBe(true);
    expect(hashA).not.toBe(hashB); // unique 128-bit random salt per hash
    expect(await verifyPassword('Correct-Horse-Battery-42!', hashA)).toBe(true);
    expect(await verifyPassword('Wrong-Password-99', hashA)).toBe(false);
    expect(await verifyPassword('', hashA)).toBe(false);

    const sanitized = sanitizePrincipal({
      principalId: 'user:onimurasame@gmail.com',
      displayName: 'Admin',
      kind: 'human',
      email: 'onimurasame@gmail.com',
      isAdmin: true,
      passwordHash: hashA,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    expect(sanitized.hasPassword).toBe(true);
    expect('passwordHash' in sanitized).toBe(false);
  });

  it('completes one-time first-run local admin setup, locks out re-initialization, persists session across restart, and enforces CSRF + rate limiting + logout revocation', async () => {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    const server = new BridgeHttpServer({
      engine,
      port: 0,
      auth: {
        allowDevHeaderAuth: false
        // Notice: zero Google OAuth config, zero adminToken — Local Auth is enabled by default!
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // 1. Fresh instance advertises localAuth enabled + needsSetup=true + default admin email onimurasame@gmail.com
    const statusBefore = (await (await fetch(`${url}/api/v1/auth/status`)).json()) as {
      authenticated: boolean;
      methods: {
        localAuth: { enabled: boolean; needsSetup: boolean; adminEmail: string; deviceKeysEnabled: boolean };
        googleOAuth: { enabled: boolean };
      };
    };
    expect(statusBefore.authenticated).toBe(false);
    expect(statusBefore.methods.localAuth.enabled).toBe(true);
    expect(statusBefore.methods.localAuth.needsSetup).toBe(true);
    expect(statusBefore.methods.localAuth.adminEmail).toBe('onimurasame@gmail.com');
    expect(statusBefore.methods.localAuth.deviceKeysEnabled).toBe(true);
    expect(statusBefore.methods.googleOAuth.enabled).toBe(false);

    // Non-admin email is rejected during first-time setup
    const wrongAdminRes = await fetch(`${url}/api/v1/auth/local/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ email: 'intruder@evil.test', password: 'StrongPassword123!' })
    });
    expect(wrongAdminRes.status).toBe(403);

    // 2. First-time setup for onimurasame@gmail.com succeeds and issues HttpOnly n1b_local_session cookie
    const setupRes = await fetch(`${url}/api/v1/auth/local/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({
        email: 'onimurasame@gmail.com',
        displayName: 'Onimurasame Admin',
        password: 'MyLocalBridgePassword!'
      })
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as {
      authenticated: boolean;
      actor: { principalId: string; email: string; isSystemAdmin: boolean; authMethod: string };
    };
    expect(setupBody.authenticated).toBe(true);
    expect(setupBody.actor.principalId).toBe('user:onimurasame@gmail.com');
    expect(setupBody.actor.isSystemAdmin).toBe(true);
    expect(setupBody.actor.authMethod).toBe('local_password');

    const setCookies = extractSetCookies(setupRes);
    const sessionCookie = cookiePairFromSetCookies(setCookies, LOCAL_SESSION_COOKIE_NAME);
    expect(sessionCookie).toContain(`${LOCAL_SESSION_COOKIE_NAME}=v2.`);
    expect(setCookies.some((c) => c.includes('HttpOnly') && c.includes('SameSite=Lax'))).toBe(true);
    // AES-256-GCM AEAD cookie MUST NOT expose email or principalId in cleartext or base64url JSON
    const cookieVal = sessionCookie.slice(sessionCookie.indexOf('=') + 1);
    const cookieSegments = cookieVal.split('.');
    expect(cookieSegments.length).toBe(4);
    for (const seg of cookieSegments.slice(1)) {
      expect(Buffer.from(seg, 'base64url').toString('utf8')).not.toContain('onimurasame@gmail.com');
    }
    const tamperedCookie = `${LOCAL_SESSION_COOKIE_NAME}=${cookieSegments[0]}.${cookieSegments[1]}.${cookieSegments[2]}X.${cookieSegments[3]}`;
    const tamperedRes = await fetch(`${url}/api/v1/me`, { headers: { Cookie: tamperedCookie } });
    expect(tamperedRes.status).toBe(401);

    // Verify random 256-bit local session key file was persisted asynchronously with 0600 permissions
    const keyStat = await fsp.stat(path.join(dataDir, '.local-session.key'));
    expect(keyStat.mode & 0o777).toBe(0o600);

    // 3. Re-running setup is locked out (409 ALREADY_INITIALIZED)
    const repeatSetup = await fetch(`${url}/api/v1/auth/local/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ email: 'onimurasame@gmail.com', password: 'AnotherPassword123!' })
    });
    expect(repeatSetup.status).toBe(409);

    // 4. Verify REST /principals and SSE snapshot NEVER leak passwordHash
    const principalsRes = await fetch(`${url}/api/v1/principals`, {
      headers: { Cookie: sessionCookie }
    });
    expect(principalsRes.status).toBe(200);
    const principalsJson = (await principalsRes.json()) as {
      principals: Array<Record<string, unknown>>;
    };
    const adminRec = principalsJson.principals.find(
      (p) => p.principalId === 'user:onimurasame@gmail.com'
    );
    expect(adminRec?.hasPassword).toBe(true);
    expect(adminRec && 'passwordHash' in adminRec).toBe(false);

    const sseSnap = await readFirstSseSnapshot(`${url}/api/v1/sse`, { Cookie: sessionCookie });
    const snapPrincipals = sseSnap.principals as Array<Record<string, unknown>>;
    expect(snapPrincipals.some((p) => 'passwordHash' in p)).toBe(false);

    // 5. CSRF defenses block cross-origin and form-encoded mutations authenticated by cookie
    const csrfCrossOrigin = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com'
      },
      body: JSON.stringify({ slug: 'csrf-t', name: 'CSRF Tenant' })
    });
    expect(csrfCrossOrigin.status).toBe(403);

    const csrfForm = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: url
      },
      body: 'slug=csrf-f&name=CSRF'
    });
    expect(csrfForm.status).toBe(403);

    // 6. Session cookie survives a full server restart via persisted .local-session.key!
    await server.close();
    activeServers.pop();

    const engine2 = new BridgeEngine({ dataDir });
    const server2 = new BridgeHttpServer({
      engine: engine2,
      port: 0,
      auth: { allowDevHeaderAuth: false }
    });
    activeServers.push(server2);
    const { url: url2 } = await server2.listen();

    const meAfterRestart = await fetch(`${url2}/api/v1/me`, {
      headers: { Cookie: sessionCookie }
    });
    expect(meAfterRestart.status).toBe(200);
    const meJson = (await meAfterRestart.json()) as {
      actor: { principalId: string; isSystemAdmin: boolean };
    };
    expect(meJson.actor.principalId).toBe('user:onimurasame@gmail.com');
    expect(meJson.actor.isSystemAdmin).toBe(true);

    // 7. Logout revokes session immediately server-side
    const logoutRes = await fetch(`${url2}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json', Origin: url2 },
      body: '{}'
    });
    expect(logoutRes.status).toBe(200);
    const meAfterLogout = await fetch(`${url2}/api/v1/me`, {
      headers: { Cookie: sessionCookie }
    });
    expect(meAfterLogout.status).toBe(401);

    // 8. Rate limiting locks out after 10 wrong password probes (429)
    for (let i = 0; i < 10; i++) {
      const bad = await fetch(`${url2}/api/v1/auth/local/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: url2 },
        body: JSON.stringify({ email: 'onimurasame@gmail.com', password: `Wrong-${i}` })
      });
      expect(bad.status).toBe(401);
    }
    const rateLimited = await fetch(`${url2}/api/v1/auth/local/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url2 },
      body: JSON.stringify({ email: 'onimurasame@gmail.com', password: 'MyLocalBridgePassword!' })
    });
    expect(rateLimited.status).toBe(429);
  });

  it('enrolls ECDSA P-256 and Portable Secret Device Security Keys, verifies challenge-response & single-use replay defense, and immediately revokes keys on DELETE or user deletion', async () => {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    const server = new BridgeHttpServer({
      engine,
      port: 0,
      auth: {
        allowDevHeaderAuth: false,
        localAuth: {
          adminEmails: ['onimurasame@gmail.com'],
          adminPassword: 'BootstrapAdminPassword!'
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // 1. Login as bootstrapped admin via email+password
    const loginRes = await fetch(`${url}/api/v1/auth/local/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({
        email: 'onimurasame@gmail.com',
        password: 'BootstrapAdminPassword!'
      })
    });
    expect(loginRes.status).toBe(200);
    const adminCookie = cookiePairFromSetCookies(
      extractSetCookies(loginRes),
      LOCAL_SESSION_COOKIE_NAME
    );

    // 2. Register an ECDSA P-256 Device Security Key (mirrors browser WebCrypto non-extractable key)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1'
    });
    const publicKeySpki = (
      publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    ).toString('base64');

    const regEcdsaRes = await fetch(`${url}/api/v1/auth/device-keys`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'Content-Type': 'application/json',
        Origin: url
      },
      body: JSON.stringify({
        deviceName: 'My Linux Workstation',
        keyType: 'ecdsa_p256',
        publicKeySpki
      })
    });
    expect(regEcdsaRes.status).toBe(201);
    const regEcdsa = (await regEcdsaRes.json()) as {
      deviceKey: { keyId: string; keyType: string; deviceName: string };
    };
    expect(regEcdsa.deviceKey.keyType).toBe('ecdsa_p256');
    const ecdsaKeyId = regEcdsa.deviceKey.keyId;

    // 3. Challenge-response 1-click sign-in using IEEE P1363 64-byte signature (exact WebCrypto format!)
    const chalRes = await fetch(`${url}/api/v1/auth/device-key/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ keyId: ecdsaKeyId })
    });
    expect(chalRes.status).toBe(200);
    const chalJson = (await chalRes.json()) as { keyId: string; challenge: string };
    const chalCookie = cookiePairFromSetCookies(
      extractSetCookies(chalRes),
      DEVICE_CHALLENGE_COOKIE_NAME
    );
    expect(chalCookie).toContain(`${DEVICE_CHALLENGE_COOKIE_NAME}=`);

    const ieeeSig = crypto
      .sign('sha256', Buffer.from(chalJson.challenge, 'utf8'), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363'
      })
      .toString('base64');

    const verifyRes = await fetch(`${url}/api/v1/auth/device-key/verify`, {
      method: 'POST',
      headers: {
        Cookie: chalCookie,
        'Content-Type': 'application/json',
        Origin: url
      },
      body: JSON.stringify({
        keyId: ecdsaKeyId,
        challenge: chalJson.challenge,
        signature: ieeeSig
      })
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      authenticated: boolean;
      actor: { principalId: string; isSystemAdmin: boolean; authMethod: string };
      deviceName: string;
    };
    expect(verifyBody.authenticated).toBe(true);
    expect(verifyBody.actor.principalId).toBe('user:onimurasame@gmail.com');
    expect(verifyBody.actor.isSystemAdmin).toBe(true);
    expect(verifyBody.actor.authMethod).toBe('device_key');
    expect(verifyBody.deviceName).toBe('My Linux Workstation');
    const deviceSessionCookie = cookiePairFromSetCookies(
      extractSetCookies(verifyRes),
      LOCAL_SESSION_COOKIE_NAME
    );

    // 4. Replaying the exact same challenge cookie MUST fail (401 CHALLENGE_REPLAYED)
    const replayRes = await fetch(`${url}/api/v1/auth/device-key/verify`, {
      method: 'POST',
      headers: {
        Cookie: chalCookie,
        'Content-Type': 'application/json',
        Origin: url
      },
      body: JSON.stringify({
        keyId: ecdsaKeyId,
        challenge: chalJson.challenge,
        signature: ieeeSig
      })
    });
    expect(replayRes.status).toBe(401);

    // Wrong signature on a fresh challenge MUST fail (401 INVALID_SIGNATURE)
    const chalRes2 = await fetch(`${url}/api/v1/auth/device-key/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ keyId: ecdsaKeyId })
    });
    const chalJson2 = (await chalRes2.json()) as { challenge: string };
    const chalCookie2 = cookiePairFromSetCookies(
      extractSetCookies(chalRes2),
      DEVICE_CHALLENGE_COOKIE_NAME
    );
    const badSigRes = await fetch(`${url}/api/v1/auth/device-key/verify`, {
      method: 'POST',
      headers: { Cookie: chalCookie2, 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({
        keyId: ecdsaKeyId,
        challenge: chalJson2.challenge,
        signature: crypto.randomBytes(64).toString('base64')
      })
    });
    expect(badSigRes.status).toBe(401);

    // 5. Revoking the ECDSA device key immediately invalidates BOTH its active session cookie AND future challenges!
    const revokeRes = await fetch(`${url}/api/v1/auth/device-keys/${encodeURIComponent(ecdsaKeyId)}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie, Origin: url }
    });
    expect(revokeRes.status).toBe(200);

    const meAfterRevoke = await fetch(`${url}/api/v1/me`, {
      headers: { Cookie: deviceSessionCookie }
    });
    expect(meAfterRevoke.status).toBe(401);

    const chalAfterRevoke = await fetch(`${url}/api/v1/auth/device-key/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ keyId: ecdsaKeyId })
    });
    expect(chalAfterRevoke.status).toBe(404);

    // 6. Add a non-admin user with local password, self-change password, issue a Portable Key File, then delete user
    const addUserRes = await fetch(`${url}/api/v1/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({
        displayName: 'Bob Operator',
        email: 'bob@example.com',
        password: 'BobInitPassword!'
      })
    });
    expect(addUserRes.status).toBe(201);

    const bobLoginRes = await fetch(`${url}/api/v1/auth/local/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ email: 'bob@example.com', password: 'BobInitPassword!' })
    });
    expect(bobLoginRes.status).toBe(200);
    const bobCookie = cookiePairFromSetCookies(
      extractSetCookies(bobLoginRes),
      LOCAL_SESSION_COOKIE_NAME
    );

    // Bob cannot change password with wrong currentPassword
    const badPwChange = await fetch(`${url}/api/v1/auth/local/password`, {
      method: 'POST',
      headers: { Cookie: bobCookie, 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ currentPassword: 'Wrong', newPassword: 'BobNewPassword!' })
    });
    expect(badPwChange.status).toBe(401);

    // Bob changes password with correct currentPassword
    const okPwChange = await fetch(`${url}/api/v1/auth/local/password`, {
      method: 'POST',
      headers: { Cookie: bobCookie, 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ currentPassword: 'BobInitPassword!', newPassword: 'BobNewPassword!' })
    });
    expect(okPwChange.status).toBe(200);

    // Bob registers a Portable Secret Device Key (n1b_dkey_...)
    const regSecretRes = await fetch(`${url}/api/v1/auth/device-keys`, {
      method: 'POST',
      headers: { Cookie: bobCookie, 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ deviceName: 'Bob USB Key', keyType: 'secret_key' })
    });
    expect(regSecretRes.status).toBe(201);
    const regSecret = (await regSecretRes.json()) as {
      deviceKey: Record<string, unknown>;
      rawDeviceKey: string;
    };
    expect(regSecret.rawDeviceKey).toMatch(/^n1b_dkey_/);
    expect('keyHash' in regSecret.deviceKey).toBe(false);
    // Secret redactor scrubs portable device keys automatically
    expect(redactSecrets(`device=${regSecret.rawDeviceKey}`)).not.toContain(regSecret.rawDeviceKey);

    // SSE snapshot exposes Bob's device key without keyHash
    const bobSnap = await readFirstSseSnapshot(`${url}/api/v1/sse`, { Cookie: bobCookie });
    const bobKeys = bobSnap.deviceKeys as Array<Record<string, unknown>>;
    expect(bobKeys.length).toBe(1);
    expect(bobKeys[0]!.deviceName).toBe('Bob USB Key');
    expect('keyHash' in bobKeys[0]!).toBe(false);

    // Portable key login succeeds
    const secretLoginRes = await fetch(`${url}/api/v1/auth/device-key/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ deviceKey: regSecret.rawDeviceKey })
    });
    expect(secretLoginRes.status).toBe(200);
    const secretCookie = cookiePairFromSetCookies(
      extractSetCookies(secretLoginRes),
      LOCAL_SESSION_COOKIE_NAME
    );

    // Admin deletes Bob -> atomically revokes Bob's portable key & active sessions!
    const delBobRes = await fetch(`${url}/api/v1/users/${encodeURIComponent('user:bob@example.com')}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie, Origin: url }
    });
    expect(delBobRes.status).toBe(200);

    const bobSessionAfterDel = await fetch(`${url}/api/v1/me`, {
      headers: { Cookie: secretCookie }
    });
    expect(bobSessionAfterDel.status).toBe(401);

    const bobKeyAfterDel = await fetch(`${url}/api/v1/auth/device-key/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ deviceKey: regSecret.rawDeviceKey })
    });
    expect(bobKeyAfterDel.status).toBe(401);
  });

  it('writes scrypt adminPasswordHash (never plaintext) via n1-bridge setup CLI and boots a working local-auth server', async () => {
    const tmpDir = await makeTempDir('n1-bridge-cli-local-setup-');
    const cfgPath = path.join(tmpDir, 'bridge.config.json');
    const dataDir = path.join(tmpDir, 'data');
    const cliPath = path.resolve('dist/cli.js');

    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'setup',
      '--non-interactive',
      '--admin-email',
      'onimurasame@gmail.com',
      '--admin-password',
      'SuperLocalPass#2026',
      '--data-dir',
      dataDir,
      '--output',
      cfgPath
    ]);
    expect(stdout).toContain('onimurasame@gmail.com');
    expect(stdout).toContain('scrypt password hash saved');

    const rawText = await fsp.readFile(cfgPath, 'utf8');
    expect(rawText).not.toContain('SuperLocalPass#2026'); // Plaintext password MUST NEVER be written!
    const cfgJson = JSON.parse(rawText) as {
      adminEmails: string[];
      adminPasswordHash: string;
      localAuth: { enabled: boolean; adminPasswordHash: string };
    };
    expect(cfgJson.adminEmails).toEqual(['onimurasame@gmail.com']);
    expect(isPasswordHash(cfgJson.adminPasswordHash)).toBe(true);
    expect(cfgJson.localAuth.enabled).toBe(true);

    // Load config through resolveBridgeServiceConfig and verify login works out-of-the-box
    const resolved = await resolveBridgeServiceConfig({
      flags: { config: cfgPath },
      env: {}
    });
    expect(resolved.localAuth).not.toBe(false);

    const engine = new BridgeEngine({ dataDir });
    const server = new BridgeHttpServer({
      engine,
      port: 0,
      auth: {
        adminToken: resolved.adminToken,
        allowDevHeaderAuth: false,
        localAuth: resolved.localAuth
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const loginRes = await fetch(`${url}/api/v1/auth/local/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({
        email: 'onimurasame@gmail.com',
        password: 'SuperLocalPass#2026'
      })
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as {
      authenticated: boolean;
      actor: { email: string; isSystemAdmin: boolean };
    };
    expect(loginBody.authenticated).toBe(true);
    expect(loginBody.actor.email).toBe('onimurasame@gmail.com');
    expect(loginBody.actor.isSystemAdmin).toBe(true);
  });

  it('normalizes single-quoted BRIDGE_ADMIN_PASSWORD_HASH from bridge.env and validates Linux installer upgrade script', async () => {
    const hash = await hashPassword('UpgradePass#2026');
    const resolved = await resolveBridgeServiceConfig({
      flags: {},
      env: {
        BRIDGE_ADMIN_EMAIL: 'onimurasame@gmail.com',
        BRIDGE_ADMIN_PASSWORD_HASH: `'${hash}'`
      }
    });
    expect(resolved.localAuth).not.toBe(false);
    if (resolved.localAuth !== false) {
      expect(resolved.localAuth.adminPasswordHash).toBe(hash);
      expect(await verifyPassword('UpgradePass#2026', resolved.localAuth.adminPasswordHash!)).toBe(true);
    }

    const installerPath = path.resolve(process.cwd(), 'deploy/linux/install-linux-service.sh');
    await execFileAsync('bash', ['-n', installerPath]);
    const scriptText = await fsp.readFile(installerPath, 'utf8');
    expect(scriptText).toContain('UPD_ADMIN_EMAILS=');
    expect(scriptText).toContain("FORMATTED_PASSWORD_HASH=\"'${BRIDGE_ADMIN_PASSWORD_HASH}'\"");
  });
});
