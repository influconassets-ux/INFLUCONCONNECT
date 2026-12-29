import { strict as assert } from 'node:assert';
import { after, before, it } from 'node:test';

import { databaseSuite } from './testing.ts';

import pg from 'pg';

import { HANDOVER_REASONS, LANGUAGES, LEAD_SCORES, LEAD_STAGES } from '@influcon/shared';

/**
 * The mirrors match the database.
 *
 * Several files in @influcon/shared declare a `const` array that mirrors a
 * Postgres enum — HANDOVER_REASONS, LEAD_STAGES, LEAD_SCORES, LANGUAGES —
 * so that the pure rule functions stay free of any database import. Each of
 * them carries a comment saying a drift test compares the two.
 *
 * Until now that test did not exist. The comment was written in 1.3 and
 * repeated in 1.4 and 1.5, and asserting a property in a comment is exactly
 * what let a plain view read across tenants for an hour in 1.4 before a real
 * test caught it. A claim nothing checks is a claim that stops being true
 * quietly.
 *
 * The failure this prevents is not theoretical. Adding a value to
 * handover_reason in a migration and forgetting the array means the rule
 * functions silently stop covering a reason the database now writes: no
 * error, no test failure, just a handover the sweep treats as returnable
 * because it is not in the list it knows about.
 *
 *   pnpm infra:up && pnpm db:migrate && pnpm --filter @influcon/db test
 */

const connectionString = process.env['DATABASE_URL'];
const describeIfDb = await databaseSuite();

/** Every mirror in @influcon/shared, against the enum it claims to mirror. */
const MIRRORS: readonly { readonly enumName: string; readonly mirror: readonly string[] }[] = [
  { enumName: 'handover_reason', mirror: HANDOVER_REASONS },
  { enumName: 'lead_stage', mirror: LEAD_STAGES },
  { enumName: 'lead_score', mirror: LEAD_SCORES },
];

describeIfDb('enum mirrors in @influcon/shared', () => {
  let admin: pg.Pool;

  before(() => {
    admin = new pg.Pool({
      connectionString: process.env['DATABASE_MIGRATION_URL'] ?? connectionString!,
      max: 2,
    });
  });

  after(async () => {
    await admin?.end();
  });

  async function valuesOf(enumName: string): Promise<string[]> {
    const { rows } = await admin.query<{ label: string }>(
      `SELECT e.enumlabel AS label
         FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = $1
        ORDER BY e.enumsortorder`,
      [enumName],
    );
    return rows.map((row) => row.label);
  }

  for (const { enumName, mirror } of MIRRORS) {
    it(`${enumName} matches its mirror exactly, in order`, async () => {
      const values = await valuesOf(enumName);

      // A missing enum means the mirror names something that does not
      // exist, which is worse than drift and would otherwise pass as an
      // empty comparison.
      assert.ok(values.length > 0, `no enum named ${enumName} in the database`);

      // Order is compared, not just membership. These arrays are shown to
      // people in the order they are declared — the pipeline board reads
      // LEAD_STAGES left to right — so a reordered enum is a reordered
      // board.
      assert.deepEqual(
        [...mirror],
        values,
        `${enumName} has drifted from its mirror in @influcon/shared`,
      );
    });
  }

  it('the agent language list matches what the database accepts', async () => {
    // language is a CHECK, not an enum, so it is read from the constraint
    // rather than pg_enum. Checked all the same: the agent writes these
    // values and a mismatch is a failed insert on a real customer message.
    const { rows } = await admin.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS definition
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'unanswered_question'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%language%'`,
    );

    assert.equal(rows.length, 1, 'expected one language check on unanswered_question');
    const definition = rows[0]!.definition;
    for (const language of LANGUAGES) {
      assert.ok(
        definition.includes(`'${language}'`),
        `the database rejects language '${language}', which @influcon/shared may produce`,
      );
    }
  });
});
