/**
 * Role-based access control.
 *
 * This file is the single, executable copy of the permission table in PRD
 * section 4 ("Who can do what"). Guards read it; nothing else decides who may
 * do what. If the PRD table changes, it changes here and the tests fail until
 * the matrix is updated deliberately.
 *
 * Two rules worth stating plainly, because they are easy to erode later:
 *
 *  - An InfluCon admin is a platform operator, NOT a super-user over customer
 *    data. Most workspace actions are denied outright; the few that are not
 *    require a live, owner-granted support grant (see `requiresSupportGrant`).
 *  - Staff are scoped to the conversations assigned to them. The role check
 *    here is necessary but not sufficient: the data layer still filters by
 *    assignment, and RLS still filters by workspace.
 */

export const ROLES = ['staff', 'owner', 'influcon_admin'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'conversation:read',
  'conversation:reply',
  'conversation:takeover',
  'draft:approve',
  'lead:write',
  'booking:write',
  'knowledge:write',
  'agent:configure',
  'channel:manage',
  'campaign:start',
  'refund:approve',
  'staff:manage',
  'data:export',
  'feature:toggle',
  'platform:health',
  'workspace:provision',
  'audit:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** `true` = allowed. `'support-grant'` = allowed only under a live grant. */
type Grant = true | 'support-grant';

const MATRIX: Record<Role, Partial<Record<Permission, Grant>>> = {
  staff: {
    // Scoped further to assigned conversations by the data layer.
    'conversation:read': true,
    'conversation:reply': true,
    'conversation:takeover': true,
    'draft:approve': true,
    'lead:write': true,
    'booking:write': true,
  },
  owner: {
    'conversation:read': true,
    'conversation:reply': true,
    'conversation:takeover': true,
    'draft:approve': true,
    'lead:write': true,
    'booking:write': true,
    'knowledge:write': true,
    'agent:configure': true,
    'channel:manage': true,
    'campaign:start': true,
    'refund:approve': true,
    'staff:manage': true,
    'data:export': true,
    'audit:read': true,
  },
  influcon_admin: {
    // Platform operations: always allowed, and never touch message content.
    'feature:toggle': true,
    'platform:health': true,
    'workspace:provision': true,
    // Support operations: allowed only while the owner's grant is live.
    'conversation:read': 'support-grant',
    'knowledge:write': 'support-grant',
    'agent:configure': 'support-grant',
    // Reconnecting a dropped channel is the commonest support task. It
    // touches credentials, never message content, and still needs the
    // owner's live grant.
    'channel:manage': 'support-grant',
    'staff:manage': 'support-grant',
    'audit:read': 'support-grant',
  },
};

export interface AccessContext {
  readonly role: Role;
  /** True only while an unexpired, owner-granted support grant covers this workspace. */
  readonly hasSupportGrant?: boolean;
}

export interface AccessDecision {
  readonly allowed: boolean;
  /** Machine-readable reason, safe to log. Never shown verbatim to end users. */
  readonly reason: 'granted' | 'role-denied' | 'support-grant-required';
}

/**
 * Decide whether a role may exercise a permission.
 *
 * Default-deny: a permission absent from the matrix is denied, so adding a new
 * permission to the union without granting it to anyone fails closed.
 */
export function decide(ctx: AccessContext, permission: Permission): AccessDecision {
  const grant = MATRIX[ctx.role]?.[permission];

  if (grant === true) {
    return { allowed: true, reason: 'granted' };
  }

  if (grant === 'support-grant') {
    return ctx.hasSupportGrant === true
      ? { allowed: true, reason: 'granted' }
      : { allowed: false, reason: 'support-grant-required' };
  }

  return { allowed: false, reason: 'role-denied' };
}

export function can(ctx: AccessContext, permission: Permission): boolean {
  return decide(ctx, permission).allowed;
}

/** Permissions this role can ever hold, support grant included. Useful for UI. */
export function permissionsFor(role: Role): Permission[] {
  return Object.keys(MATRIX[role] ?? {}) as Permission[];
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}
