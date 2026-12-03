import {
  AuthenticatedPrincipal,
  BridgeEvent,
  EffectiveRepoAuthority,
  GROUP_ROLE_RANK,
  GroupRecord,
  GroupRole,
  REPO_ROLE_RANK,
  RepoRole,
  RepoStreamRecord,
  TenantRecord,
  TenantRole
} from '../core/types.js';

export interface RbacReadState {
  tenants: Record<string, TenantRecord>;
  groups: Record<string, GroupRecord>;
  repos: Record<string, RepoStreamRecord>;
}

/**
 * Hierarchical Authority Model for Number One Bridge:
 *
 * 1. Tenant (overarching container):
 *      - `owner` (highest tenant authority — full control over Tenant, all Groups, and all Repos)
 *      - `member` (belongs to tenant; concrete permissions derived from Group & Repo roles)
 * 2. Group (multiple Groups inside a Tenant), in strict order of authority:
 *      - `group_owner`  (rank 3): manage group, manage group members/roles, register/manage repos, ingest & read
 *      - `collaborator` (rank 2): register repos (becoming repo owner), ingest streams into group repos, read group streams
 *      - `reader`       (rank 1): read-only access to group streams, analytics, and SSE feeds
 * 3. Repo / Stream (inside a Group, with an Owner), in strict order of authority:
 *      - `owner`  (rank 2): manage repo metadata, transfer ownership, grant/revoke repo roles, ingest & read
 *      - `reader` (rank 1): read-only access to this specific repo stream, analytics, and SSE feed
 */

export function getTenantRole(
  state: RbacReadState,
  principalId: string,
  tenantId: string
): TenantRole | null {
  const tenant = state.tenants[tenantId];
  if (!tenant) return null;
  if (tenant.ownerId === principalId) return 'owner';
  return tenant.members[principalId] ?? null;
}

export function getGroupRole(
  state: RbacReadState,
  principalId: string,
  groupId: string
): GroupRole | null {
  const group = state.groups[groupId];
  if (!group) return null;
  return group.members[principalId] ?? null;
}

export function getRepoRole(
  state: RbacReadState,
  principalId: string,
  repoId: string
): RepoRole | null {
  const repo = state.repos[repoId];
  if (!repo) return null;
  if (repo.ownerId === principalId) return 'owner';
  return repo.members[principalId] ?? null;
}

export function isTenantOwner(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  tenantId: string
): boolean {
  if (actor.isSystemAdmin) return true;
  return getTenantRole(state, actor.principalId, tenantId) === 'owner';
}

export function canManageTenant(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  tenantId: string
): boolean {
  return isTenantOwner(state, actor, tenantId);
}

export function canCreateGroupInTenant(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  tenantId: string
): boolean {
  const tenant = state.tenants[tenantId];
  if (!tenant || tenant.status !== 'active') return false;
  return isTenantOwner(state, actor, tenantId);
}

export function canManageGroup(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  groupId: string
): boolean {
  const group = state.groups[groupId];
  if (!group) return false;
  if (actor.isSystemAdmin) return true;
  if (isTenantOwner(state, actor, group.tenantId)) return true;
  return getGroupRole(state, actor.principalId, groupId) === 'group_owner';
}

export function canRegisterRepoInGroup(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  groupId: string
): boolean {
  const group = state.groups[groupId];
  if (!group || group.status !== 'active') return false;
  const tenant = state.tenants[group.tenantId];
  if (!tenant || tenant.status !== 'active') return false;
  if (actor.isSystemAdmin) return true;
  if (isTenantOwner(state, actor, group.tenantId)) return true;
  const role = getGroupRole(state, actor.principalId, groupId);
  return role !== null && GROUP_ROLE_RANK[role] >= GROUP_ROLE_RANK.collaborator;
}

export function canReadGroup(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  groupId: string
): boolean {
  const group = state.groups[groupId];
  if (!group) return false;
  if (actor.isSystemAdmin) return true;
  if (isTenantOwner(state, actor, group.tenantId)) return true;
  if (getGroupRole(state, actor.principalId, groupId) !== null) return true;
  // Also visible if actor holds any repo-level role on a repo inside this group
  for (const repo of Object.values(state.repos)) {
    if (repo.groupId === groupId && getRepoRole(state, actor.principalId, repo.repoId) !== null) {
      return true;
    }
  }
  return false;
}

export function canReadTenant(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  tenantId: string
): boolean {
  const tenant = state.tenants[tenantId];
  if (!tenant) return false;
  if (actor.isSystemAdmin) return true;
  if (getTenantRole(state, actor.principalId, tenantId) !== null) return true;
  for (const group of Object.values(state.groups)) {
    if (group.tenantId === tenantId && canReadGroup(state, actor, group.groupId)) {
      return true;
    }
  }
  return false;
}

export function evaluateRepoAuthority(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  repoId: string
): EffectiveRepoAuthority {
  const repo = state.repos[repoId];
  if (!repo) {
    return {
      canRead: false,
      canIngest: false,
      canManageRepo: false,
      canManageMembers: false,
      canTransferOwnership: false,
      source: 'none',
      highestRoleLabel: 'None'
    };
  }

  if (actor.isSystemAdmin) {
    return {
      canRead: true,
      canIngest: true,
      canManageRepo: true,
      canManageMembers: true,
      canTransferOwnership: true,
      source: 'system_admin',
      highestRoleLabel: 'System Admin'
    };
  }

  if (isTenantOwner(state, actor, repo.tenantId)) {
    return {
      canRead: true,
      canIngest: true,
      canManageRepo: true,
      canManageMembers: true,
      canTransferOwnership: true,
      source: 'tenant_owner',
      highestRoleLabel: 'Tenant Owner'
    };
  }

  const groupRole = getGroupRole(state, actor.principalId, repo.groupId);
  const repoRole = getRepoRole(state, actor.principalId, repoId);

  if (groupRole === 'group_owner') {
    return {
      canRead: true,
      canIngest: true,
      canManageRepo: true,
      canManageMembers: true,
      canTransferOwnership: true,
      source: 'group_owner',
      highestRoleLabel: 'Group Owner'
    };
  }

  if (repoRole === 'owner') {
    return {
      canRead: true,
      canIngest: true,
      canManageRepo: true,
      canManageMembers: true,
      canTransferOwnership: true,
      source: 'repo_owner',
      highestRoleLabel: 'Repo Owner'
    };
  }

  if (groupRole === 'collaborator') {
    return {
      canRead: true,
      canIngest: true,
      canManageRepo: false,
      canManageMembers: false,
      canTransferOwnership: false,
      source: 'collaborator',
      highestRoleLabel: 'Group Collaborator'
    };
  }

  if (groupRole === 'reader') {
    return {
      canRead: true,
      canIngest: false,
      canManageRepo: false,
      canManageMembers: false,
      canTransferOwnership: false,
      source: 'group_reader',
      highestRoleLabel: 'Group Reader'
    };
  }

  if (repoRole === 'reader') {
    return {
      canRead: true,
      canIngest: false,
      canManageRepo: false,
      canManageMembers: false,
      canTransferOwnership: false,
      source: 'repo_reader',
      highestRoleLabel: 'Repo Reader'
    };
  }

  return {
    canRead: false,
    canIngest: false,
    canManageRepo: false,
    canManageMembers: false,
    canTransferOwnership: false,
    source: 'none',
    highestRoleLabel: 'None'
  };
}

export function canReadRepo(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  repoId: string
): boolean {
  return evaluateRepoAuthority(state, actor, repoId).canRead;
}

export function canIngestRepo(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  repoId: string
): boolean {
  const repo = state.repos[repoId];
  if (!repo || repo.status !== 'active') return false;
  const group = state.groups[repo.groupId];
  const tenant = state.tenants[repo.tenantId];
  if (!group || group.status !== 'active' || !tenant || tenant.status !== 'active') return false;
  return evaluateRepoAuthority(state, actor, repoId).canIngest;
}

/**
 * Determines whether a principal is authorized to observe a BridgeEvent (audit log & SSE).
 * Strictly enforces tenant/group/repo isolation so unauthorized streams never leak over SSE.
 */
export function canReadBridgeEvent(
  state: RbacReadState,
  actor: AuthenticatedPrincipal,
  event: BridgeEvent
): boolean {
  if (actor.isSystemAdmin) return true;

  if (event.repoId) {
    return canReadRepo(state, actor, event.repoId);
  }
  if (event.groupId) {
    return canReadGroup(state, actor, event.groupId);
  }
  if (event.tenantId) {
    return canReadTenant(state, actor, event.tenantId);
  }
  if (
    event.type === 'principal.registered' ||
    event.type === 'principal.updated' ||
    event.type === 'principal.deleted' ||
    event.type === 'principal.password.set' ||
    event.type === 'principal.token.issued' ||
    event.type === 'principal.token.revoked' ||
    event.type === 'device.key.registered' ||
    event.type === 'device.key.revoked'
  ) {
    const targetId = typeof event.payload.principalId === 'string' ? event.payload.principalId : '';
    return targetId === actor.principalId || event.actorId === actor.principalId;
  }
  return false;
}

export function compareGroupRoleAuthority(a: GroupRole, b: GroupRole): number {
  return GROUP_ROLE_RANK[a] - GROUP_ROLE_RANK[b];
}

export function compareRepoRoleAuthority(a: RepoRole, b: RepoRole): number {
  return REPO_ROLE_RANK[a] - REPO_ROLE_RANK[b];
}
