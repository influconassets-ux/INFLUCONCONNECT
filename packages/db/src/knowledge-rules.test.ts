import { strict as assert } from 'node:assert';
import { after, before, it } from 'node:test';

import { dbError } from './db-error.ts';
import { databaseSuite } from './testing.ts';

import { sql } from 'drizzle-orm';
import pg from 'pg';

import { createDatabase, createPool, withTenant, type Database } from '../dist/client.js';
import { retrieveApproved } from '../dist/retrieval.js';

/**
 * Work package 1.4: what the database guarantees about knowledge and the
 * agent.
 *
 * Scope of Work acceptance tests covered here:
 *
 *   1.4.1  "text is extracted and shown for approval" — the status path, and
 *          that a rejected source records who rejected it
 *   1.4.2  "correct source is found for the test questions"
 *   1.4.7  the 50-question test: one verdict per question, a run that has
 *          not finished has no result
 *
 * And the rule that matters most in this package: the assistant can only
 * read content a person approved. That is held by a view, not a convention,
 * and the test that proves it is the first one here.
 *
 *   pnpm infra:up && pnpm db:migrate && pnpm --filter @influcon/db test
 */

const connectionString = process.env['DATABASE_URL'];
const describeIfDb = await databaseSuite();

describeIfDb('knowledge and agent rules (work package 1.4)', () => {
  let pool: pg.Pool;
  let db: Database;
  let admin: pg.Pool;

  let workspaceA: string;
  let workspaceB: string;
  let agentA: string;
  let agentB: string;
  let ownerA: string;
  let ownerB: string;

  const requestId = '00000000-0000-4000-8000-0000000000a4';
  const ctx = (workspaceId: string) => ({
    workspaceId,
    userId: null,
    role: 'owner' as const,
    hasSupportGrant: false,
    requestId,
  });

  /** A source with its chunks, in whatever status the test needs. */
  async function addSource(
    workspaceId: string,
    agentId: string,
    approver: string,
    title: string,
    status: string,
    passages: readonly string[],
  ): Promise<string> {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO knowledge_source (workspace_id, agent_id, kind, title, status,
                                     approved_by, approved_at, rejected_at, rejected_by)
       VALUES ($1, $2, 'faq', $3, $4::knowledge_status,
               CASE WHEN $4 = 'approved' THEN $5::uuid END,
               CASE WHEN $4 = 'approved' THEN now() END,
               CASE WHEN $4 = 'rejected' THEN now() END,
               CASE WHEN $4 = 'rejected' THEN $5::uuid END)
       RETURNING id`,
      [workspaceId, agentId, title, status, approver],
    );
    const sourceId = rows[0]!.id;

    for (const [index, content] of passages.entries()) {
      await admin.query(
        `INSERT INTO knowledge_chunk (workspace_id, source_id, ordinal, content, locator)
         VALUES ($1, $2, $3, $4, $5)`,
        [workspaceId, sourceId, index + 1, content, `line ${String(index + 1)}`],
      );
    }

    return sourceId;
  }

  before(async () => {
    pool = createPool({ connectionString: connectionString!, max: 4, ssl: false });
    db = createDatabase(pool);
    admin = new pg.Pool({
      connectionString: process.env['DATABASE_MIGRATION_URL'] ?? connectionString!,
      max: 2,
    });

    const suffix = String(Date.now()).slice(-10);

    const { rows: workspaces } = await admin.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, status)
       VALUES ('Knowledge A', $1, 'active'), ('Knowledge B', $2, 'active')
       RETURNING id`,
      [`knowledge-a-${suffix}`, `knowledge-b-${suffix}`],
    );
    workspaceA = workspaces[0]!.id;
    workspaceB = workspaces[1]!.id;

    const { rows: users } = await admin.query<{ id: string }>(
      `INSERT INTO app_user (workspace_id, email, name, role)
       VALUES ($1, $3, 'Asha', 'owner'), ($2, $4, 'Bela', 'owner') RETURNING id`,
      [workspaceA, workspaceB, `asha-${suffix}@example.com`, `bela-${suffix}@example.com`],
    );
    ownerA = users[0]!.id;
    ownerB = users[1]!.id;

    const { rows: agents } = await admin.query<{ id: string }>(
      `INSERT INTO agent (workspace_id, name) VALUES ($1, 'Assistant'), ($2, 'Assistant')
       RETURNING id`,
      [workspaceA, workspaceB],
    );
    agentA = agents[0]!.id;
    agentB = agents[1]!.id;

    await addSource(workspaceA, agentA, ownerA, 'Price list', 'approved', [
      'The signature keratin treatment is Rs 1200 and takes about ninety minutes.',
      'Haircut and blow dry is Rs 400 on weekdays and Rs 500 at the weekend.',
    ]);
    await addSource(workspaceA, agentA, ownerA, 'Draft offers', 'awaiting_approval', [
      'Flat 50 percent off every keratin treatment this month, no conditions.',
    ]);
    await addSource(workspaceB, agentB, ownerB, 'Other salon prices', 'approved', [
      'Our keratin treatment is Rs 9999 and includes a free consultation.',
    ]);
  });

  after(async () => {
    await pool?.end();
    await admin?.end();
  });

  // --- The rule the whole package rests on -----------------------------------

  it('never retrieves content a person has not approved', async () => {
    const hits = await withTenant(db, ctx(workspaceA), (tx) =>
      retrieveApproved(tx, 'keratin treatment discount'),
    );

    assert.ok(hits.length > 0, 'expected the approved price list to match');
    assert.ok(
      hits.every((hit) => !hit.content.includes('50 percent')),
      'an unapproved draft offer was retrievable',
    );
  });

  it('never retrieves another workspace content', async () => {
    const hits = await withTenant(db, ctx(workspaceA), (tx) =>
      retrieveApproved(tx, 'keratin treatment price'),
    );

    assert.ok(
      hits.every((hit) => !hit.content.includes('9999')),
      "another workspace's price list was retrievable",
    );
  });

  // --- 1.4.2: the correct source is found ------------------------------------

  it('finds the passage that answers the question, not merely the document', async () => {
    const hits = await withTenant(db, ctx(workspaceA), (tx) =>
      retrieveApproved(tx, 'how much is a haircut and blow dry'),
    );

    assert.ok(hits.length > 0);
    assert.match(hits[0]!.content, /Haircut and blow dry/);
  });

  it('finds a passage despite a misspelling', async () => {
    const hits = await withTenant(db, ctx(workspaceA), (tx) =>
      retrieveApproved(tx, 'keratn treatment'),
    );

    assert.ok(hits.length > 0, 'trigram matching should have caught the misspelling');
    assert.match(hits[0]!.content, /keratin/i);
  });

  it('returns nothing for a question the content does not cover', async () => {
    const hits = await withTenant(db, ctx(workspaceA), (tx) =>
      retrieveApproved(tx, 'do you repair motorcycles'),
    );

    assert.deepEqual(hits, []);
  });

  it('returns nothing for an empty question rather than everything', async () => {
    const hits = await withTenant(db, ctx(workspaceA), (tx) => retrieveApproved(tx, '   '));
    assert.deepEqual(hits, []);
  });

  it('carries the source title and locator, so a reply can show its working', async () => {
    const hits = await withTenant(db, ctx(workspaceA), (tx) =>
      retrieveApproved(tx, 'signature keratin'),
    );

    assert.equal(hits[0]?.sourceTitle, 'Price list');
    assert.equal(hits[0]?.locator, 'line 1');
    assert.ok(hits[0]!.score > 0 && hits[0]!.score <= 1);
  });

  // --- 1.4.1: extraction and approval ----------------------------------------

  it('records who rejected a source and refuses a rejection with no timestamp', async () => {
    await assert.rejects(
      admin.query(
        `INSERT INTO knowledge_source (workspace_id, agent_id, kind, title, status)
         VALUES ($1, $2, 'pdf', 'Bad scan', 'rejected')`,
        [workspaceA, agentA],
      ),
      dbError(/knowledge_source_failure_shape/),
    );
  });

  // --- 1.4.7: the 50-question test -------------------------------------------

  it('refuses a finished run with no verdict, and a verdict on a run still going', async () => {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO agent_qa_run (workspace_id, agent_id) VALUES ($1, $2) RETURNING id`,
      [workspaceA, agentA],
    );
    const runId = rows[0]!.id;

    await assert.rejects(
      admin.query(`UPDATE agent_qa_run SET state = 'complete', finished_at = now() WHERE id = $1`, [
        runId,
      ]),
      dbError(/qa_run_verdict_shape/),
    );

    // Still running, so it cannot carry a finish time either.
    await assert.rejects(
      admin.query(`UPDATE agent_qa_run SET finished_at = now() WHERE id = $1`, [runId]),
      dbError(/qa_run_finish_shape/),
    );
  });

  it('allows one answer per question number and refuses a duplicate', async () => {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO agent_qa_run (workspace_id, agent_id) VALUES ($1, $2) RETURNING id`,
      [workspaceA, agentA],
    );
    const runId = rows[0]!.id;

    await admin.query(
      `INSERT INTO agent_qa_item (workspace_id, run_id, ordinal, question)
       VALUES ($1, $2, 1, 'Are you open on Sunday?')`,
      [workspaceA, runId],
    );

    await assert.rejects(
      admin.query(
        `INSERT INTO agent_qa_item (workspace_id, run_id, ordinal, question)
         VALUES ($1, $2, 1, 'Asked twice by mistake')`,
        [workspaceA, runId],
      ),
      dbError(/qa_item_unique_per_run/),
    );
  });

  it('refuses a judged item with no timestamp', async () => {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO agent_qa_run (workspace_id, agent_id) VALUES ($1, $2) RETURNING id`,
      [workspaceA, agentA],
    );

    await assert.rejects(
      admin.query(
        `INSERT INTO agent_qa_item (workspace_id, run_id, ordinal, question, verdict)
         VALUES ($1, $2, 1, 'Judged with no record of when', 'good')`,
        [workspaceA, rows[0]!.id],
      ),
      dbError(/qa_item_judgement_shape/),
    );
  });

  // --- 1.4.8: the unanswered list --------------------------------------------

  it('groups two phrasings of one question into a single row', async () => {
    await withTenant(db, ctx(workspaceA), async (tx) => {
      for (const question of ['Do you do nails?', 'do you do nails']) {
        await tx.execute(sql`
          INSERT INTO unanswered_question
                 (workspace_id, agent_id, question, normalised, reason)
          VALUES (${workspaceA}, ${agentA}, ${question}, 'do you do nails', 'no_source')
          ON CONFLICT (workspace_id, normalised) WHERE normalised IS NOT NULL
          DO UPDATE SET occurrences = unanswered_question.occurrences + 1,
                        last_seen_at = now()
        `);
      }

      const { rows } = await tx.execute<{ occurrences: number }>(sql`
        SELECT occurrences FROM unanswered_question
         WHERE workspace_id = ${workspaceA} AND normalised = 'do you do nails'
      `);

      assert.equal(rows.length, 1);
      assert.equal(Number(rows[0]!.occurrences), 2);
    });
  });
});
