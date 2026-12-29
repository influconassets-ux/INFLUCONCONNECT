import { strict as assert } from 'node:assert';
import { after, before, it } from 'node:test';

import { dbError } from './db-error.ts';
import { databaseSuite } from './testing.ts';

import pg from 'pg';

import { createPool } from '../dist/client.js';

/**
 * Work package 1.5: what the database guarantees about leads.
 *
 * Scope of Work acceptance tests covered here:
 *
 *   1.5.1  "name, need, source and contact are saved" (LD-01), and the part
 *          the acceptance test does not say out loud: saved *once*, however
 *          many times an at-least-once queue runs the capture job
 *   1.5.2  "leads move through all five stages" (LD-02), with a history that
 *          records each move and cannot be rewritten afterwards
 *   1.5.3  "score and reason are shown" (LD-03) — enforced as a constraint,
 *          so a score with no reason cannot be stored at all
 *
 * The isolation test is here for the same reason it is in every other
 * package: a pipeline that leaks is worse than no pipeline, because a lead
 * is a name, a phone number and what somebody wants to buy.
 *
 *   pnpm infra:up && pnpm db:migrate && pnpm --filter @influcon/db test
 */

const connectionString = process.env['DATABASE_URL'];
const describeIfDb = await databaseSuite();

describeIfDb('lead rules (work package 1.5)', () => {
  let pool: pg.Pool;
  let admin: pg.Pool;

  let workspaceA: string;
  let workspaceB: string;
  let ownerA: string;
  let contactA: string;
  let contactB: string;
  let conversationA: string;
  let conversationB: string;

  before(async () => {
    pool = createPool({ connectionString: connectionString!, max: 4, ssl: false });
    admin = new pg.Pool({
      connectionString: process.env['DATABASE_MIGRATION_URL'] ?? connectionString!,
      max: 2,
    });

    const suffix = String(Date.now()).slice(-10);

    const { rows: workspaces } = await admin.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, status)
       VALUES ('Lead A', $1, 'active'), ('Lead B', $2, 'active')
       RETURNING id`,
      [`lead-a-${suffix}`, `lead-b-${suffix}`],
    );
    workspaceA = workspaces[0]!.id;
    workspaceB = workspaces[1]!.id;

    const { rows: users } = await admin.query<{ id: string }>(
      `INSERT INTO app_user (workspace_id, email, name, role)
       VALUES ($1, $2, 'Owner A', 'owner')
       RETURNING id`,
      [workspaceA, `lead-a-${suffix}@example.test`],
    );
    ownerA = users[0]!.id;

    const { rows: contacts } = await admin.query<{ id: string }>(
      `INSERT INTO contact (workspace_id, phone, name)
       VALUES ($1, $3, 'Asha'), ($2, $4, 'Bela')
       RETURNING id`,
      [workspaceA, workspaceB, `+91${suffix}`, `+92${suffix}`],
    );
    contactA = contacts[0]!.id;
    contactB = contacts[1]!.id;

    const { rows: channels } = await admin.query<{ id: string }>(
      `INSERT INTO channel (workspace_id, kind, external_account_id, widget_public_key,
                            allowed_origins, status)
       VALUES ($1, 'web_widget', $3, $5, ARRAY['https://a.example.com'], 'connected'),
              ($2, 'web_widget', $4, $6, ARRAY['https://b.example.com'], 'connected')
       RETURNING id`,
      [
        workspaceA,
        workspaceB,
        `lead-a-${suffix}`,
        `lead-b-${suffix}`,
        `pk_lead_a_${suffix}`,
        `pk_lead_b_${suffix}`,
      ],
    );

    const { rows: conversations } = await admin.query<{ id: string }>(
      `INSERT INTO conversation (workspace_id, contact_id, channel_id)
       VALUES ($1, $3, $5), ($2, $4, $6)
       RETURNING id`,
      [workspaceA, workspaceB, contactA, contactB, channels[0]!.id, channels[1]!.id],
    );
    conversationA = conversations[0]!.id;
    conversationB = conversations[1]!.id;
  });

  after(async () => {
    await pool?.end();
    await admin?.end();
  });

  /** Inserts a lead the way the capture job does, returning its id or null. */
  async function capture(
    workspaceId: string,
    contactId: string,
    conversationId: string | null,
    need: string,
  ): Promise<string | null> {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO lead (workspace_id, contact_id, conversation_id, need, source,
                         captured_automatically)
       VALUES ($1, $2, $3, $4, 'web_widget', true)
       ON CONFLICT (conversation_id) WHERE conversation_id IS NOT NULL
                                       AND stage NOT IN ('completed', 'lost')
       DO NOTHING
       RETURNING id`,
      [workspaceId, contactId, conversationId, need],
    );
    return rows[0]?.id ?? null;
  }

  async function stageOf(id: string): Promise<string> {
    const { rows } = await admin.query<{ stage: string }>(`SELECT stage FROM lead WHERE id = $1`, [
      id,
    ]);
    return rows[0]!.stage;
  }

  // --- 1.5.1, LD-01 ---------------------------------------------------------

  it('saves the name, need, source and contact together', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'wants to book a facial');
    assert.ok(id);

    const { rows } = await admin.query<{
      name: string;
      need: string;
      source: string;
      phone: string;
      stage: string;
    }>(
      `SELECT c.name, l.need, l.source, c.phone, l.stage
         FROM lead l JOIN contact c ON c.id = l.contact_id
        WHERE l.id = $1`,
      [id],
    );

    const row = rows[0]!;
    assert.equal(row.name, 'Asha');
    assert.equal(row.need, 'wants to book a facial');
    assert.equal(row.source, 'web_widget');
    assert.ok(row.phone.startsWith('+91'));
    // A captured lead starts at the left of the board, not somewhere clever.
    assert.equal(row.stage, 'new');

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  it('puts one conversation on the board once, however often capture runs', async () => {
    // The job that captures leads runs from BullMQ, which is at-least-once.
    // Without the partial unique index this is two rows for one customer.
    const first = await capture(workspaceA, contactA, conversationA, 'wants to book');
    const second = await capture(workspaceA, contactA, conversationA, 'wants to book');

    assert.ok(first);
    assert.equal(second, null, 'the retried capture created a second lead');

    const { rows } = await admin.query<{ count: string }>(
      `SELECT count(*) FROM lead WHERE conversation_id = $1`,
      [conversationA],
    );
    assert.equal(rows[0]!.count, '1');

    await admin.query('DELETE FROM lead WHERE id = $1', [first]);
  });

  it('lets the same customer come back as a new lead once the first is finished', async () => {
    // A salon customer who booked in March and returns in September is a
    // second sale, not a duplicate. Collapsing them would lose the first
    // from the reports.
    const march = await capture(workspaceA, contactA, conversationA, 'facial in march');
    assert.ok(march);
    await admin.query(`UPDATE lead SET stage = 'completed' WHERE id = $1`, [march]);

    const september = await capture(workspaceA, contactA, conversationA, 'facial in september');
    assert.ok(september, 'a returning customer was refused a new lead');

    await admin.query('DELETE FROM lead WHERE id = ANY($1::uuid[])', [[march, september]]);
  });

  // --- 1.5.2, LD-02 ---------------------------------------------------------

  it('moves a lead through all five stages', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'walks the board');
    assert.ok(id);

    for (const stage of ['interested', 'booked', 'completed']) {
      await admin.query(`UPDATE lead SET stage = $2::lead_stage WHERE id = $1`, [id, stage]);
      assert.equal(await stageOf(id), stage);
    }

    // 'lost' is reached from the live part of the board, not from completed.
    const other = await capture(workspaceA, contactA, conversationA, 'goes cold');
    assert.ok(other);
    await admin.query(
      `UPDATE lead SET stage = 'lost', lost_reason = 'went with a cheaper salon' WHERE id = $1`,
      [other],
    );
    assert.equal(await stageOf(other), 'lost');

    await admin.query('DELETE FROM lead WHERE id = ANY($1::uuid[])', [[id, other]]);
  });

  it('refuses to mark a lead lost without saying why', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'vanishes');
    assert.ok(id);

    await assert.rejects(
      admin.query(`UPDATE lead SET stage = 'lost' WHERE id = $1`, [id]),
      dbError(/lead_lost_has_reason/),
    );

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  it('refuses a lost reason on a lead that is not lost', async () => {
    // Stale data shown as current is its own kind of bug: a lead back in
    // 'interested' still carrying "went with a competitor" misleads whoever
    // opens it next.
    const id = await capture(workspaceA, contactA, conversationA, 'comes back');
    assert.ok(id);

    await assert.rejects(
      admin.query(`UPDATE lead SET lost_reason = 'left over' WHERE id = $1`, [id]),
      dbError(/lead_lost_has_reason/),
    );

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  it('records each move in a history that cannot be rewritten', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'has a history');
    assert.ok(id);

    await admin.query(
      `INSERT INTO lead_stage_change (workspace_id, lead_id, from_stage, to_stage, moved_by)
       VALUES ($1, $2, NULL, 'new', NULL), ($1, $2, 'new', 'interested', $3)`,
      [workspaceA, id, ownerA],
    );

    const { rows } = await admin.query<{ to_stage: string; moved_by: string | null }>(
      `SELECT to_stage, moved_by FROM lead_stage_change
        WHERE lead_id = $1 ORDER BY moved_at`,
      [id],
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.moved_by, null, 'the arrival row claimed an author');
    assert.equal(rows[1]!.moved_by, ownerA);

    // Nobody rewrites history, the migrator included. "How long did this
    // take" is only an answer if nobody can revise it afterwards.
    await assert.rejects(
      admin.query(`UPDATE lead_stage_change SET to_stage = 'booked' WHERE lead_id = $1`, [id]),
      dbError(/append-only/),
    );

    // And the application cannot remove it. This is a privilege, not a
    // trigger: 0014 grants influcon_app only SELECT and INSERT. 0015 made
    // that distinction on purpose, because a trigger that refuses DELETE
    // also refuses the cascade behind a DPDP erasure.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceA]);
      await assert.rejects(
        client.query(`DELETE FROM lead_stage_change WHERE lead_id = $1`, [id]),
        dbError(/permission denied/i),
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);

    // The cascade ran, which is the whole point of 0015.
    const { rows: left } = await admin.query(
      `SELECT id FROM lead_stage_change WHERE lead_id = $1`,
      [id],
    );
    assert.equal(left.length, 0, 'deleting a lead left its history behind');
  });

  it('refuses a history row that moves a lead to the stage it is already in', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'stands still');
    assert.ok(id);

    await assert.rejects(
      admin.query(
        `INSERT INTO lead_stage_change (workspace_id, lead_id, from_stage, to_stage)
         VALUES ($1, $2, 'new', 'new')`,
        [workspaceA, id],
      ),
      dbError(/lead_stage_change_moves/),
    );

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  // --- 1.5.3, LD-03 ---------------------------------------------------------

  it('refuses a score with no reason', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'is hot');
    assert.ok(id);

    await assert.rejects(
      admin.query(`UPDATE lead SET score = 'hot' WHERE id = $1`, [id]),
      dbError(/lead_score_has_reason/),
    );

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  it('refuses a score with no weight or no time, so the reason can be checked', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'is half scored');
    assert.ok(id);

    await assert.rejects(
      admin.query(`UPDATE lead SET score = 'hot', score_reason = 'asked to book' WHERE id = $1`, [
        id,
      ]),
      dbError(/lead_score_shape/),
    );

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  it('stores a score with its reason and the signals behind it', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'is fully scored');
    assert.ok(id);

    const signals = [
      { kind: 'asked_to_book', weight: 4, quote: 'Can I book for Friday?' },
      { kind: 'gave_a_date', weight: 3, quote: 'Can I book for Friday?' },
    ];

    await admin.query(
      `UPDATE lead
          SET score = 'hot', score_reason = $2, score_weight = 7,
              scored_at = now(), signals = $3::jsonb
        WHERE id = $1`,
      [id, 'Hot: asked to book and named a date.', JSON.stringify(signals)],
    );

    const { rows } = await admin.query<{
      score: string;
      score_reason: string;
      signals: { kind: string; quote: string }[];
    }>(`SELECT score, score_reason, signals FROM lead WHERE id = $1`, [id]);

    const row = rows[0]!;
    assert.equal(row.score, 'hot');
    assert.match(row.score_reason, /asked to book/);
    // The point of keeping the signals: the reason can be read back to the
    // customer's own words instead of taken on faith.
    assert.equal(row.signals.length, 2);
    assert.equal(row.signals[0]!.quote, 'Can I book for Friday?');

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  it('refuses signals that are not a list', async () => {
    const id = await capture(workspaceA, contactA, conversationA, 'has bad signals');
    assert.ok(id);

    await assert.rejects(
      admin.query(`UPDATE lead SET signals = '{"kind":"asked_to_book"}'::jsonb WHERE id = $1`, [
        id,
      ]),
      dbError(/lead_signals_is_array/),
    );

    await admin.query('DELETE FROM lead WHERE id = $1', [id]);
  });

  // --- Isolation ------------------------------------------------------------

  it('never shows one workspace the leads of another', async () => {
    const mine = await capture(workspaceA, contactA, conversationA, 'belongs to A');
    const theirs = await capture(workspaceB, contactB, conversationB, 'belongs to B');
    assert.ok(mine);
    assert.ok(theirs);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceA]);

      const { rows } = await client.query<{ id: string; need: string }>(
        `SELECT id, need FROM lead ORDER BY created_at`,
      );
      assert.equal(rows.length, 1, 'a scoped session saw more than its own workspace leads');
      assert.equal(rows[0]!.need, 'belongs to A');

      // And not by id either, which is the lookup an enumerating attacker
      // would reach for.
      const { rows: direct } = await client.query(`SELECT id FROM lead WHERE id = $1`, [theirs]);
      assert.equal(direct.length, 0);

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    await admin.query('DELETE FROM lead WHERE id = ANY($1::uuid[])', [[mine, theirs]]);
  });

  it('never shows one workspace the pipeline history of another', async () => {
    const theirs = await capture(workspaceB, contactB, conversationB, 'history of B');
    assert.ok(theirs);
    await admin.query(
      `INSERT INTO lead_stage_change (workspace_id, lead_id, from_stage, to_stage)
       VALUES ($1, $2, NULL, 'new')`,
      [workspaceB, theirs],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceA]);
      const { rows } = await client.query(`SELECT id FROM lead_stage_change WHERE lead_id = $1`, [
        theirs,
      ]);
      assert.equal(rows.length, 0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    await admin.query('DELETE FROM lead WHERE id = $1', [theirs]);
  });

  it('refuses to write a lead into another workspace', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceA]);
      await assert.rejects(
        client.query(
          `INSERT INTO lead (workspace_id, contact_id, need) VALUES ($1, $2, 'planted')`,
          [workspaceB, contactB],
        ),
        dbError(/row-level security|violates/i),
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
