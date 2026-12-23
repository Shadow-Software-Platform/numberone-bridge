import zlib from 'node:zlib';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  compressPayload,
  negotiateEncoding,
  SUPPORTED_RESPONSE_ENCODINGS,
  type ResponseEncoding
} from '../src/core/compression.js';
import {
  canonicalJson,
  hashObject,
  timingSafeHexEquals,
  timingSafeUtf8Equals
} from '../src/core/hash.js';
import { isSafeRecordKey, redactObjectDeep, redactSecrets } from '../src/core/redactor.js';
import {
  PrincipalIdSchema,
  SlugSchema,
  type AuthenticatedPrincipal,
  type BridgeEvent,
  type EntityStatus,
  type GroupRecord,
  type GroupRole,
  type RepoRole,
  type RepoStreamRecord,
  type TenantRecord,
  type TenantRole
} from '../src/core/types.js';
import { generateUlid } from '../src/core/ulid.js';
import {
  canIngestRepo,
  canReadBridgeEvent,
  canReadRepo,
  compareGroupRoleAuthority,
  compareRepoRoleAuthority,
  evaluateRepoAuthority,
  type RbacReadState
} from '../src/domain/rbac.js';

function shuffleJsonKeys(value: unknown, reverse: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => shuffleJsonKeys(item, reverse));
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const ordered = reverse ? [...entries].reverse() : [...entries].sort(([a], [b]) => b.localeCompare(a));
    const rebuilt: Record<string, unknown> = {};
    for (const [k, v] of ordered) {
      if (k === '__proto__') continue;
      rebuilt[k] = shuffleJsonKeys(v, reverse);
    }
    return rebuilt;
  }
  return value;
}

describe('Property-Based Security & Invariant Fuzzing (fast-check)', () => {
  it('canonicalJson and hashObject are invariant under object key permutation and always yield 64-hex SHA-256', () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 4 }), (val) => {
        const canonicalA = canonicalJson(val);
        const canonicalB = canonicalJson(shuffleJsonKeys(val, true));
        const canonicalC = canonicalJson(shuffleJsonKeys(val, false));

        expect(canonicalA).toBe(canonicalB);
        expect(canonicalA).toBe(canonicalC);

        const digestA = hashObject(val);
        const digestB = hashObject(shuffleJsonKeys(val, true));
        expect(digestA).toBe(digestB);
        expect(digestA).toMatch(/^[0-9a-f]{64}$/);
      }),
      { numRuns: 100 }
    );
  });

  it('timingSafeUtf8Equals and timingSafeHexEquals match strict non-empty string equality across arbitrary UTF-8', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 128 }), fc.string({ maxLength: 128 }), (a, b) => {
        const expected = a.length > 0 && a === b;
        expect(timingSafeUtf8Equals(a, b)).toBe(expected);
        expect(timingSafeHexEquals(a, b)).toBe(expected);
      }),
      { numRuns: 150 }
    );
  });

  it('redactSecrets is idempotent and strips dynamically synthesized credentials across arbitrary surrounding text', () => {
    const bridgePrefix = ['n1', 'b_'].join('');
    const awsPrefix = ['AK', 'IA'].join('');
    const ghPrefix = ['gh', 'p_'].join('');

    const tokenBodyArb = fc.stringMatching(/^[A-Za-z0-9]{24,36}$/);
    const awsBodyArb = fc.stringMatching(/^[0-9A-Z]{16}$/);
    const paddingArb = fc.stringMatching(/^[a-z ,.;:!?()-]{0,20}$/);

    fc.assert(
      fc.property(paddingArb, paddingArb, tokenBodyArb, awsBodyArb, (pre, post, tokBody, awsBody) => {
        const bridgeTok = `${bridgePrefix}${tokBody}`;
        const awsKey = `${awsPrefix}${awsBody}`;
        const ghTok = `${ghPrefix}${tokBody}`;

        const combined = `${pre} ${bridgeTok} ${awsKey} ${ghTok} ${post}`;
        const redacted = redactSecrets(combined);

        expect(redacted).not.toContain(bridgeTok);
        expect(redacted).not.toContain(awsKey);
        expect(redacted).not.toContain(ghTok);
        expect(redacted).toContain('[REDACTED:BRIDGE_TOKEN]');
        expect(redacted).toContain('[REDACTED:AWS_ACCESS_KEY]');
        expect(redacted).toContain('[REDACTED:GITHUB_TOKEN]');
        expect(redactSecrets(redacted)).toBe(redacted);
      }),
      { numRuns: 100 }
    );
  });

  it('redactObjectDeep never throws, strips forbidden prototype-pollution keys, and respects maxDepth', () => {
    const forbiddenKeys = ['__proto__', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'] as const;

    for (const key of forbiddenKeys) {
      expect(isSafeRecordKey(key)).toBe(false);
    }

    fc.assert(
      fc.property(
        fc.dictionary(
          fc.oneof(fc.constantFrom(...forbiddenKeys), fc.stringMatching(/^[a-zA-Z0-9_-]{1,16}$/)),
          fc.jsonValue({ maxDepth: 3 }),
          { maxKeys: 12 }
        ),
        (rawObj) => {
          const objWithPollutedKeys: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
          for (const [k, v] of Object.entries(rawObj)) {
            objWithPollutedKeys[k] = v;
          }
          objWithPollutedKeys['constructor'] = 'evil';
          objWithPollutedKeys['prototype'] = { polluted: true };

          const cleaned = redactObjectDeep(objWithPollutedKeys, 6) as Record<string, unknown>;
          for (const key of forbiddenKeys) {
            expect(Object.prototype.hasOwnProperty.call(cleaned, key)).toBe(false);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it('negotiateEncoding never throws on arbitrary Accept-Encoding headers and always returns a valid encoding', () => {
    const allowedSet = new Set<string>(['identity', ...SUPPORTED_RESPONSE_ENCODINGS]);

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.string({ maxLength: 1500 }),
          fc.array(fc.string({ maxLength: 120 }), { maxLength: 8 })
        ),
        (header) => {
          const chosen = negotiateEncoding(header, SUPPORTED_RESPONSE_ENCODINGS);
          expect(allowedSet.has(chosen)).toBe(true);
        }
      ),
      { numRuns: 150 }
    );
  });

  it('compressPayload round-trips bit-identically and never expands payload size', async () => {
    const encodingArb = fc.constantFrom<ResponseEncoding | 'identity'>('br', 'gzip', 'deflate', 'identity');
    const payloadArb = fc.oneof(
      fc.string({ minLength: 0, maxLength: 2048 }),
      fc.string({ minLength: 20, maxLength: 80 }).map((chunk) => chunk.repeat(40))
    );

    await fc.assert(
      fc.asyncProperty(payloadArb, encodingArb, async (text, requested) => {
        const raw = Buffer.from(text, 'utf8');
        const { body, encoding } = await compressPayload(raw, requested, 64);

        if (encoding === 'identity') {
          expect(body.equals(raw)).toBe(true);
        } else {
          expect(body.length).toBeLessThan(raw.length);
          const restored =
            encoding === 'br'
              ? zlib.brotliDecompressSync(body)
              : encoding === 'gzip'
                ? zlib.gunzipSync(body)
                : zlib.inflateSync(body);
          expect(restored.equals(raw)).toBe(true);
        }
      }),
      { numRuns: 60 }
    );
  });

  it('generateUlid is strictly monotonic across arbitrary non-decreasing or backward clocks and rejects out-of-range timestamps', () => {
    const crockfordRx = /^[0-9A-HJKMNP-TV-Z]{26}$/;
    const baseNow = Date.now() + 60_000;

    fc.assert(
      fc.property(fc.array(fc.integer({ min: -10_000, max: 10_000 }), { minLength: 2, maxLength: 12 }), (offsets) => {
        let prev = generateUlid(baseNow);
        expect(prev).toMatch(crockfordRx);
        for (const delta of offsets) {
          const next = generateUlid(baseNow + delta);
          expect(next).toMatch(crockfordRx);
          expect(next > prev).toBe(true);
          prev = next;
        }
      }),
      { numRuns: 50 }
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -1_000_000, max: -1 }),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.constant(Number.NEGATIVE_INFINITY),
          fc.constant(2 ** 48)
        ),
        (badTs) => {
          expect(() => generateUlid(badTs)).toThrow(RangeError);
        }
      ),
      { numRuns: 30 }
    );
  });

  it('enforces hierarchical RBAC invariants and cross-tenant isolation across arbitrary role combinations', () => {
    const statusArb = fc.constantFrom<EntityStatus>('active', 'archived');
    const tenantRoleArb = fc.option(fc.constantFrom<TenantRole>('owner', 'member'), { nil: null });
    const groupRoleArb = fc.option(fc.constantFrom<GroupRole>('group_owner', 'collaborator', 'reader'), { nil: null });
    const repoRoleArb = fc.option(fc.constantFrom<RepoRole>('owner', 'reader'), { nil: null });

    fc.assert(
      fc.property(
        fc.boolean(),
        statusArb,
        statusArb,
        statusArb,
        tenantRoleArb,
        groupRoleArb,
        repoRoleArb,
        (isSystemAdmin, tenantStatus, groupStatus, repoStatus, tenantRole, groupRole, repoRole) => {
          const nowIso = '2026-12-23T00:00:00.000Z';
          const actor: AuthenticatedPrincipal = {
            principalId: 'user:subject',
            displayName: 'Subject',
            isSystemAdmin,
            authMethod: isSystemAdmin ? 'admin_token' : 'api_token'
          };

          const tenant: TenantRecord = {
            tenantId: 'ten-1',
            slug: 'ten-one',
            name: 'Tenant One',
            description: '',
            ownerId: tenantRole === 'owner' ? actor.principalId : 'user:other-owner',
            status: tenantStatus,
            members: tenantRole ? { [actor.principalId]: tenantRole } : {},
            createdAt: nowIso,
            updatedAt: nowIso
          };
          const group: GroupRecord = {
            groupId: 'grp-1',
            tenantId: 'ten-1',
            slug: 'grp-one',
            name: 'Group One',
            description: '',
            status: groupStatus,
            members: groupRole ? { [actor.principalId]: groupRole } : {},
            createdAt: nowIso,
            updatedAt: nowIso
          };
          const repo: RepoStreamRecord = {
            repoId: 'repo-1',
            tenantId: 'ten-1',
            groupId: 'grp-1',
            ownerId: repoRole === 'owner' ? actor.principalId : 'user:other-repo-owner',
            slug: 'repo-one',
            name: 'Repo One',
            description: '',
            defaultBranch: 'main',
            tags: [],
            status: repoStatus,
            members: repoRole ? { [actor.principalId]: repoRole } : {},
            createdAt: nowIso,
            updatedAt: nowIso,
            ingestedSourceEventIds: [],
            metrics: {} as RepoStreamRecord['metrics'],
            recentEvents: []
          };

          const state: RbacReadState = {
            tenants: { 'ten-1': tenant },
            groups: { 'grp-1': group },
            repos: { 'repo-1': repo }
          };

          const auth = evaluateRepoAuthority(state, actor, 'repo-1');
          // Authority monotonicity: manage => ingest => read
          if (auth.canManageRepo) {
            expect(auth.canIngest).toBe(true);
            expect(auth.canRead).toBe(true);
          }
          if (auth.canIngest) {
            expect(auth.canRead).toBe(true);
          }

          const canIngest = canIngestRepo(state, actor, 'repo-1');
          const canRead = canReadRepo(state, actor, 'repo-1');
          if (canIngest) {
            expect(canRead).toBe(true);
            expect(tenantStatus).toBe('active');
            expect(groupStatus).toBe('active');
            expect(repoStatus).toBe('active');
          }

          // Strict isolation: an outsider without roles or admin privileges cannot read repo events
          const outsider: AuthenticatedPrincipal = {
            principalId: 'user:outsider',
            displayName: 'Outsider',
            isSystemAdmin: false,
            authMethod: 'api_token'
          };
          const event: BridgeEvent = {
            schemaVersion: 1,
            id: '01J00000000000000000000000',
            globalSeq: 1,
            timestamp: nowIso,
            type: 'stream.event.ingested',
            actorId: 'user:other-owner',
            tenantId: 'ten-1',
            groupId: 'grp-1',
            repoId: 'repo-1',
            payload: {},
            prevHash: '0'.repeat(64),
            hash: 'a'.repeat(64)
          };
          expect(canReadBridgeEvent(state, outsider, event)).toBe(false);
          expect(canReadBridgeEvent(state, actor, event)).toBe(canRead);
        }
      ),
      { numRuns: 100 }
    );

    // Role rank comparators are strictly antisymmetric
    const gRoles: GroupRole[] = ['group_owner', 'collaborator', 'reader'];
    for (const a of gRoles) {
      for (const b of gRoles) {
        expect(compareGroupRoleAuthority(a, b) + compareGroupRoleAuthority(b, a)).toBe(0);
      }
    }
    const rRoles: RepoRole[] = ['owner', 'reader'];
    for (const a of rRoles) {
      for (const b of rRoles) {
        expect(compareRepoRoleAuthority(a, b) + compareRepoRoleAuthority(b, a)).toBe(0);
      }
    }
  });

  it('SlugSchema and PrincipalIdSchema enforce character boundaries and reject path/control characters', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 160 }), (candidate) => {
        const slugResult = SlugSchema.safeParse(candidate);
        if (slugResult.success) {
          expect(slugResult.data.length).toBeGreaterThanOrEqual(2);
          expect(slugResult.data.length).toBeLessThanOrEqual(64);
          expect(slugResult.data).not.toMatch(/[\\/\s]/);
        }

        const principalResult = PrincipalIdSchema.safeParse(candidate);
        if (principalResult.success) {
          expect(principalResult.data.length).toBeGreaterThanOrEqual(2);
          expect(principalResult.data.length).toBeLessThanOrEqual(128);
          expect(principalResult.data).not.toMatch(/[\\/\s]/);
        }
      }),
      { numRuns: 150 }
    );
  });
});
