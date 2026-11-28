import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthenticatedPrincipal } from '../src/core/types.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';

const tempDirs: string[] = [];

async function makeEngine(): Promise<BridgeEngine> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-rbac-'));
  tempDirs.push(dir);
  const engine = new BridgeEngine({ dataDir: dir });
  await engine.start();
  return engine;
}

function actor(principalId: string, isSystemAdmin = false): AuthenticatedPrincipal {
  return {
    principalId,
    displayName: principalId,
    isSystemAdmin,
    authMethod: isSystemAdmin ? 'admin_token' : 'api_token'
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('Hierarchical Tenant / Group / Repo RBAC Authority Model', () => {
  it('enforces Tenant -> Group (group_owner > collaborator > reader) -> Repo (owner > reader) precedence', async () => {
    const engine = await makeEngine();

    const tenantOwner = actor('user:tenant-owner');
    const groupOwner = actor('user:group-owner');
    const collaborator = actor('user:collab');
    const groupReader = actor('user:group-reader');
    const repoOwner = actor('user:repo-owner');
    const repoReader = actor('user:repo-reader');
    const outsider = actor('user:outsider');

    // 1. Tenant Owner creates Tenant and multiple Groups inside it
    const { tenant } = await engine.createTenant(tenantOwner, {
      slug: 'acme-corp',
      name: 'Acme Corp'
    });

    const { group: groupA } = await engine.createGroup(tenantOwner, tenant.tenantId, {
      slug: 'platform-a',
      name: 'Platform A',
      ownerId: groupOwner.principalId
    });
    const { group: groupB } = await engine.createGroup(tenantOwner, tenant.tenantId, {
      slug: 'platform-b',
      name: 'Platform B'
    });

    // Non-tenant owner cannot create a group in the tenant
    await expect(
      engine.createGroup(groupOwner, tenant.tenantId, { slug: 'unauth', name: 'Unauth' })
    ).rejects.toThrow(/Tenant Owner/i);

    // 2. Group Owner grants Collaborator and Reader in Group A
    await engine.grantGroupRole(groupOwner, groupA.groupId, collaborator.principalId, 'collaborator');
    await engine.grantGroupRole(groupOwner, groupA.groupId, groupReader.principalId, 'reader');

    // Collaborator and Reader CANNOT grant or revoke group roles
    await expect(
      engine.grantGroupRole(collaborator, groupA.groupId, outsider.principalId, 'reader')
    ).rejects.toThrow(/Group Owner/i);
    await expect(
      engine.grantGroupRole(groupReader, groupA.groupId, outsider.principalId, 'reader')
    ).rejects.toThrow(/Group Owner/i);

    // Last Group Owner cannot self-demote or revoke themselves
    await expect(
      engine.grantGroupRole(groupOwner, groupA.groupId, groupOwner.principalId, 'collaborator')
    ).rejects.toThrow(/sole remaining Group Owner/i);

    // 3. Repo registration & Repo Roles (Owner > Reader)
    // Group Owner can register repo and assign repoOwner
    const { repo: repo1 } = await engine.registerRepo(groupOwner, groupA.groupId, {
      slug: 'service-core',
      name: 'service-core',
      ownerId: repoOwner.principalId
    });

    // Collaborator can register a repo owned by themselves, but NOT assign a different owner
    const { repo: repo2 } = await engine.registerRepo(collaborator, groupA.groupId, {
      slug: 'collab-tool',
      name: 'collab-tool'
    });
    expect(repo2.ownerId).toBe(collaborator.principalId);

    await expect(
      engine.registerRepo(collaborator, groupA.groupId, {
        slug: 'spoofed-owner',
        name: 'spoofed-owner',
        ownerId: repoOwner.principalId
      })
    ).rejects.toThrow(/different initial Repo Owner/i);

    // Group Reader CANNOT register repos
    await expect(
      engine.registerRepo(groupReader, groupA.groupId, { slug: 'denied', name: 'denied' })
    ).rejects.toThrow(/Collaborator/i);

    // Repo in Group B (separate group inside same Tenant)
    const { repo: repoB } = await engine.registerRepo(tenantOwner, groupB.groupId, {
      slug: 'secret-b',
      name: 'secret-b'
    });

    // Repo Owner grants repo-level Reader to repoReader on repo1
    await engine.grantRepoRole(repoOwner, repo1.repoId, repoReader.principalId, 'reader');

    // Repo Reader CANNOT grant roles or ingest events
    await expect(
      engine.grantRepoRole(repoReader, repo1.repoId, outsider.principalId, 'reader')
    ).rejects.toThrow(/Repo Owner/i);
    await expect(
      engine.ingestStreamEvents(repoReader, repo1.repoId, {
        type: 'fs.modified',
        summary: 'blocked'
      })
    ).rejects.toThrow(/ingest/i);

    // Group Reader CANNOT ingest events
    await expect(
      engine.ingestStreamEvents(groupReader, repo1.repoId, {
        type: 'fs.modified',
        summary: 'blocked'
      })
    ).rejects.toThrow(/ingest/i);

    // Collaborator CAN ingest into repo1, but CANNOT manage repo1 roles (since not repo owner or group owner)
    const ingestRes = await engine.ingestStreamEvents(collaborator, repo1.repoId, {
      type: 'git.commit',
      summary: 'collaborator commit'
    });
    expect(ingestRes.acceptedCount).toBe(1);
    await expect(
      engine.grantRepoRole(collaborator, repo1.repoId, outsider.principalId, 'reader')
    ).rejects.toThrow(/Repo Owner/i);

    // Repo Owner, Group Owner, and Tenant Owner can all ingest into repo1
    await expect(
      engine.ingestStreamEvents(repoOwner, repo1.repoId, { type: 'chat.turn', summary: 'owner turn' })
    ).resolves.toMatchObject({ acceptedCount: 1 });
    await expect(
      engine.ingestStreamEvents(groupOwner, repo1.repoId, { type: 'directive.issued', summary: 'group owner directive' })
    ).resolves.toMatchObject({ acceptedCount: 1 });
    await expect(
      engine.ingestStreamEvents(tenantOwner, repo1.repoId, { type: 'lesson.captured', summary: 'tenant owner lesson' })
    ).resolves.toMatchObject({ acceptedCount: 1 });

    // Visibility isolation assertions:
    // - tenantOwner sees all 3 repos across Group A & Group B
    expect(engine.projection.listVisibleRepos(tenantOwner).map((r) => r.repoId).sort()).toEqual(
      [repo1.repoId, repo2.repoId, repoB.repoId].sort()
    );
    // - groupReader sees Group A repos (repo1, repo2) but NOT Group B (repoB)
    expect(engine.projection.listVisibleRepos(groupReader).map((r) => r.repoId).sort()).toEqual(
      [repo1.repoId, repo2.repoId].sort()
    );
    // - repoReader sees ONLY repo1 (not sibling repo2, not repoB!)
    expect(engine.projection.listVisibleRepos(repoReader).map((r) => r.repoId)).toEqual([repo1.repoId]);
    // - outsider sees ZERO repos
    expect(engine.projection.listVisibleRepos(outsider)).toEqual([]);

    // Primary Repo Owner cannot be revoked before ownership transfer
    await expect(
      engine.revokeRepoRole(groupOwner, repo1.repoId, repoOwner.principalId)
    ).rejects.toThrow(/Transfer repository ownership/i);

    // Ownership transfer shifts ownerId and updates previous owner to reader
    await engine.transferRepoOwnership(repoOwner, repo1.repoId, {
      newOwnerId: collaborator.principalId,
      previousOwnerRole: 'reader'
    });
    const updated = engine.getRepoView(collaborator, repo1.repoId);
    expect(updated.ownerId).toBe(collaborator.principalId);
    expect(updated.members[repoOwner.principalId]).toBe('reader');
    expect(updated.effectiveAuthority.source).toBe('repo_owner');

    await engine.stop();
  });
});
