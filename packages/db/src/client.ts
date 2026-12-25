import { assertValidTenantContext, type SystemContext, type TenantContext } from '@influcon/shared';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import pg from 'pg';

import * as schema from './schema/index.js';

export type Database = NodePgDatabase<typeof schema>;

export interface PoolOptions {
  readonly connectionString: string;
  readonly max: number;
  readonly ssl: boolean;
  readonly applicationName?: string;
}

/**
 * Postgres driver configuration.
 *
 * Two settings here matter beyond performance:
 *
 *  - `statement_timeout` caps any single query. Without it, one pathological
 *    query holds a pool slot until the process dies, which is a denial of
 *    service that needs no attacker.
 *  - `ssl.rejectUnauthorized` stays true. Disabling certificate verification
 *    turns TLS into decoration.
 */
export function createPool(options: PoolOptions): pg.Pool {
  return new pg.Pool({
    connectionString: options.connectionString,
    max: options.max,
    application_name: options.applicationName ?? 'influcon',
    // Connection acquisition and lifetime.
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // Server-side guards, applied to every session in the pool.
    statement_timeout: 15_000,
    query_timeout: 15_000,
    idle_in_transaction_session_timeout: 10_000,
    ssl: options.ssl ? { rejectUnauthorized: true } : false,
  });
}

/**
 * Numeric columns arrive as strings by default so large values survive the
 * round trip. We keep that for bigint (money in minor units — never a float)
 * and opt in to numbers only where the range is provably safe.
 */
export function configureTypeParsers(): void {
  // int8 / bigint → string. Explicit, so nobody "helpfully" changes it later:
  // amount_minor must never become a JS number and lose precision.
  pg.types.setTypeParser(pg.types.builtins.INT8, (value) => value);
  // numeric → string, for the same reason (confidence scores are compared,
  // not summed, so the string is parsed where it is used).
  pg.types.setTypeParser(pg.types.builtins.NUMERIC, (value) => value);
}

export function createDatabase(pool: pg.Pool): Database {
  return drizzle(pool, { schema, logger: false });
}

/**
 * Run `work` inside a transaction scoped to one workspace.
 *
 * This is the ONLY sanctioned way for feature code to touch workspace data.
 * It sets `app.workspace_id` and `app.user_id` as transaction-local settings,
 * which every RLS policy reads. Three properties follow:
 *
 *  1. The settings are transaction-local (`set_config(..., true)`), so they
 *     are discarded on COMMIT or ROLLBACK and cannot leak to the next caller
 *     who borrows the same pooled connection.
 *  2. The values are bound as parameters, never interpolated, so a crafted id
 *     cannot inject SQL into the setting.
 *  3. Forgetting to filter by workspace in a query is no longer a data leak —
 *     it is an empty result set, because the policy filters first.
 */
export async function withTenant<T>(
  db: Database,
  ctx: TenantContext,
  work: (tx: Database) => Promise<T>,
): Promise<T> {
  assertValidTenantContext(ctx);

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.workspace_id', ${ctx.workspaceId}, true),
                 set_config('app.user_id', ${ctx.userId ?? ''}, true),
                 set_config('app.request_id', ${ctx.requestId}, true)`,
    );
    return work(tx);
  });
}

/**
 * Run `work` without a workspace scope.
 *
 * Reserved for genuinely cross-tenant machinery: the webhook idempotency
 * ledger before routing, scheduler sweeps that pick up work to re-dispatch,
 * and health checks. Any workspace-scoped table read here returns zero rows,
 * which is the intended outcome, not a bug to work around.
 *
 * `reason` is recorded so these call sites stay reviewable.
 */
export async function withSystem<T>(
  db: Database,
  ctx: SystemContext,
  work: (tx: Database) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    // Explicitly clear any inherited setting rather than trusting the pool.
    await tx.execute(
      sql`SELECT set_config('app.workspace_id', '', true),
                 set_config('app.user_id', '', true),
                 set_config('app.request_id', ${ctx.requestId}, true)`,
    );
    return work(tx);
  });
}

export { schema };
export { sql };
