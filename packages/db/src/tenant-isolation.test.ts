import { strict as assert } from 'node:assert';
import { after, before, it } from 'node:test';

import { dbError } from './db-error.ts';
import { databaseSuite } from './testing.ts';

import { sql } from 'drizzle-orm';
import pg from 'pg';

// Imported from the compiled output rather than from source: this is an
// integration test, and the artifact consumers load is the one worth
// exercising. `pnpm test` builds first.
import {
  createDatabase,
  createPool,
  withSystem,
  withTenant,
  type Database,
} from '../dist/client.js';

/**
 * Cross-workspace isolation tests.
 *
 * Scope of Work task 1.1.3, accepted when "cross-business access tests all
 * fail, as intended", and PRD launch checklist, "Cross-business access tests
 * all fail, as intended".
 *
 * These tests run against a real PostgreSQL instance as the UNPRIVILEGED
 * application role. Running them as a superuser would prove nothing, because
 * superusers bypass row-level security — so the first test asserts the role
 * is not privileged before anything else runs.
 *
 *   pnpm infra:up && pnpm db:migrate && pnpm --filter @influcon/db test
 */

const connectionString = process.env['DATABASE_URL'];
const describeIfDb = await databaseSuite();

describeIfDb('tenant isolation (row-level security)', () => {
  let pool: pg.Pool;
  let db: Database;
  let workspaceA: string;
  let workspaceB: string;
  let userA: string;
  let contactB: string;

  const requestId = '00000000-0000-4000-8000-000000000001';

  before(async () => {
    pool = createPool({ connectionString: connectionString!, max: 4, ssl: false });
    db = createDatabase(pool);

    // Fixtures are created with a privileged connection, because creating a
    // workspace is itself a cross-tenant operation (it is what the InfluCon
    // admin panel does through a dedicated, audited path).
    const admin = new pg.Pool({
      connectionString: process.env['DATABASE_MIGRATION_URL'] ?? connectionString!,
      max: 1,
    });

    // Digits only: phone numbers are constrained to E.164, so a base-36
    // suffix would be rejected by the CHECK constraint.
    const suffix = String(Date.now()).slice(-10);
    const { rows: workspaces } = await admin.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, status)
       VALUES ('Isolation A', $1, 'active'), ('Isolation B', $2, 'active')
       RETURNING id`,
      [`iso-a-${suffix}`, `iso-b-${suffix}`],
    );
    workspaceA = workspaces[0]!.id;
    workspaceB = workspaces[1]!.id;

    const { rows: users } = await admin.query<{ id: string }>(
      `INSERT INTO app_user (workspace_id, email, name, role)
       VALUES ($1, $3, 'Owner A', 'owner'), ($2, $4, 'Owner B', 'owner')
       RETURNING id`,
      [workspaceA, workspaceB, `a-${suffix}@example.test`, `b-${suffix}@example.test`],
    );
    userA = users[0]!.id;

    const { rows: contacts } = await admin.query<{ id: string }>(
      `INSERT INTO contact (workspace_id, phone, name)
       VALUES ($1, $2, 'Contact B')
       RETURNING id`,
      [workspaceB, `+91${suffix}`],
    );
    contactB = contacts[0]!.id;

    await admin.end();
  });

  after(async () => {
    await pool?.end();
  });

  it('connects as a role that cannot bypass row-level security', async () => {
    const result = await pool.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      'SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user',
    );
    const role = result.rows[0];
    assert.ok(role, 'current_user must exist in pg_roles');
    assert.equal(role.rolsuper, false, 'the application must not connect as a superuser');
    assert.equal(role.rolbypassrls, false, 'the application role must not hold BYPASSRLS');
  });

  it('returns nothing when no workspace is set on the session', async () => {
    const rows = await withSystem(db, { scope: 'system', reason: 'test', requestId }, (tx) =>
      tx.execute(sql`SELECT id FROM contact`),
    );
    assert.equal(rows.rows.length, 0, 'an unscoped session must see no tenant rows');
  });

  it('hides another workspace rows from a scoped session', async () => {
    const rows = await withTenant(
      db,
      { workspaceId: workspaceA, userId: userA, role: 'owner', hasSupportGrant: false, requestId },
      (tx) => tx.execute(sql`SELECT id FROM contact`),
    );
    const ids = rows.rows.map((row) => (row as { id: string }).id);
    assert.ok(!ids.includes(contactB), 'workspace A must not see a contact from workspace B');
  });

  it('refuses a direct lookup of another workspace record by id', async () => {
    // The strongest form of the test: the attacker already knows the UUID.
    const rows = await withTenant(
      db,
      { workspaceId: workspaceA, userId: userA, role: 'owner', hasSupportGrant: false, requestId },
      (tx) => tx.execute(sql`SELECT id FROM contact WHERE id = ${contactB}`),
    );
    assert.equal(rows.rows.length, 0, 'a known foreign id must still return no rows');
  });

  it('refuses to write a row belonging to another workspace', async () => {
    await assert.rejects(
      () =>
        withTenant(
          db,
          {
            workspaceId: workspaceA,
            userId: userA,
            role: 'owner',
            hasSupportGrant: false,
            requestId,
          },
          (tx) =>
            tx.execute(
              sql`INSERT INTO contact (workspace_id, phone, name)
                  VALUES (${workspaceB}, '+919000000001', 'Smuggled')`,
            ),
        ),
      dbError(/row-level security|new row violates/i),
      'the WITH CHECK clause must reject a cross-workspace insert',
    );
  });

  it('refuses to move an existing row into another workspace', async () => {
    await assert.rejects(
      () =>
        withTenant(
          db,
          {
            workspaceId: workspaceB,
            userId: null,
            role: 'owner',
            hasSupportGrant: false,
            requestId,
          },
          (tx) =>
            tx.execute(sql`UPDATE contact SET workspace_id = ${workspaceA} WHERE id = ${contactB}`),
        ),
      dbError(/row-level security|new row violates/i),
      'a row must not be re-parented into another workspace',
    );
  });

  it('does not leak the workspace setting to the next transaction', async () => {
    // Transaction-local settings are the reason pooled connections are safe.
    await withTenant(
      db,
      { workspaceId: workspaceB, userId: null, role: 'owner', hasSupportGrant: false, requestId },
      (tx) => tx.execute(sql`SELECT 1`),
    );

    const leaked = await pool.query<{ value: string | null }>(
      "SELECT current_setting('app.workspace_id', true) AS value",
    );
    const value = leaked.rows[0]?.value;
    assert.ok(
      value === null || value === '',
      `workspace scope leaked outside its transaction: ${String(value)}`,
    );
  });

  it('keeps the audit log append-only', async () => {
    await withTenant(
      db,
      { workspaceId: workspaceA, userId: userA, role: 'owner', hasSupportGrant: false, requestId },
      (tx) =>
        tx.execute(
          sql`INSERT INTO audit_log (workspace_id, actor_user_id, actor_role, action, target_type)
              VALUES (${workspaceA}, ${userA}, 'owner', 'test.append', 'test')`,
        ),
    );

    await assert.rejects(
      () =>
        withTenant(
          db,
          {
            workspaceId: workspaceA,
            userId: userA,
            role: 'owner',
            hasSupportGrant: false,
            requestId,
          },
          (tx) => tx.execute(sql`DELETE FROM audit_log WHERE action = 'test.append'`),
        ),
      dbError(/append-only|permission denied/i),
      'audit rows must not be deletable by the application',
    );
  });
});
