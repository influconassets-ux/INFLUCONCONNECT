import { z } from 'zod';

import type { Role } from './rbac.js';

/**
 * The tenant and actor context carried through every request and every
 * background job.
 *
 * This object is the application-side half of multi-tenancy. The database-side
 * half is row-level security, which is authoritative: if these two ever
 * disagree, Postgres wins and the query returns nothing. The application never
 * relies on its own filtering alone.
 */

export const uuidSchema = z.string().uuid();

export interface TenantContext {
  /** The workspace whose data this unit of work may touch. */
  readonly workspaceId: string;
  /** The authenticated user, or `null` for system-initiated work. */
  readonly userId: string | null;
  readonly role: Role;
  /** True only while an unexpired support grant covers this workspace. */
  readonly hasSupportGrant: boolean;
  /** Correlates logs, audit rows and client error reports. */
  readonly requestId: string;
}

/**
 * Context for work that legitimately runs outside any single workspace:
 * migrations, platform health, cross-workspace scheduling sweeps.
 *
 * Code holding this context must never read workspace-scoped tables through
 * the application pool — RLS will return zero rows, by design.
 */
export interface SystemContext {
  readonly scope: 'system';
  readonly reason: string;
  readonly requestId: string;
}

export type ExecutionContext = TenantContext | SystemContext;

export function isTenantContext(ctx: ExecutionContext): ctx is TenantContext {
  return !('scope' in ctx);
}

/**
 * Validate a context before it is used to set the database session variable.
 *
 * The workspace id reaches Postgres through `set_config`, and the value is
 * always bound as a parameter rather than interpolated. Validating it as a
 * UUID here is defence in depth, and it also catches the far more common bug:
 * an empty or undefined id silently widening a query.
 */
export function assertValidTenantContext(ctx: TenantContext): void {
  const parsed = uuidSchema.safeParse(ctx.workspaceId);
  if (!parsed.success) {
    throw new Error('TenantContext.workspaceId must be a UUID');
  }
  if (ctx.userId !== null && !uuidSchema.safeParse(ctx.userId).success) {
    throw new Error('TenantContext.userId must be a UUID or null');
  }
}
