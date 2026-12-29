import { strict as assert } from 'node:assert';
import { after, before, it } from 'node:test';

import { dbError } from './db-error.ts';
import { databaseSuite } from './testing.ts';

import { sql } from 'drizzle-orm';
import pg from 'pg';

import { createDatabase, createPool, withTenant, type Database } from '../dist/client.js';

/**
 * Work package 1.3: the rules the database enforces for the team inbox.
 *
 * Scope of Work acceptance tests covered here:
 *
 *   1.3.2  "AI never sends after takeover"
 *   1.3.3  one pending draft per conversation; a decided draft is not reopened
 *   1.3.4  notes are append-only
 *   1.3.5  the same alert is not raised twice while it is open
 *
 * And the rule added in review: a takeover is held, not owned, so the
 * schema must support releasing it back to the AI and must refuse the
 * impossible in-between states.
 *
 * Run against a real PostgreSQL as the UNPRIVILEGED application role:
 *
 *   pnpm infra:up && pnpm db:migrate && pnpm --filter @influcon/db test
 */

const connectionString = process.env['DATABASE_URL'];
const describeIfDb = await databaseSuite();

describeIfDb('team inbox rules (work package 1.3)', () => {
  let pool: pg.Pool;
  let db: Database;
  let admin: pg.Pool;

  let workspaceA: string;
  let channelA: string;
  let conversationA: string;
  let staffA: string;

  const requestId = '00000000-0000-4000-8000-0000000000a3';
  const ctx = (workspaceId: string) => ({
    workspaceId,
    userId: null,
    role: 'owner' as const,
    hasSupportGrant: false,
    requestId,
  });

  /**
   * A fresh conversation per test, so one test's state cannot set up
   * another's. It needs its own contact too: a contact has at most one
   * conversation per channel, which is the constraint that stops a customer
   * ending up with two parallel threads on the same number.
   */
  let contactSeq = 0;
  async function newConversation(): Promise<string> {
    contactSeq += 1;
    const { rows: contacts } = await admin.query<{ id: string }>(
      `INSERT INTO contact (workspace_id, phone, name) VALUES ($1, $2, 'Test') RETURNING id`,
      [workspaceA, `+9177${String(Date.now()).slice(-8)}${String(contactSeq).padStart(3, '0')}`],
    );

    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO conversation (workspace_id, contact_id, channel_id, last_customer_message_at)
       VALUES ($1, $2, $3, now()) RETURNING id`,
      [workspaceA, contacts[0]!.id, channelA],
    );
    return rows[0]!.id;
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
      `INSERT INTO workspace (name, slug, status) VALUES ('Inbox A', $1, 'active') RETURNING id`,
      [`inbox-a-${suffix}`],
    );
    workspaceA = workspaces[0]!.id;

    const { rows: channels } = await admin.query<{ id: string }>(
      `INSERT INTO channel (workspace_id, kind, external_account_id, waba_id, status)
       VALUES ($1, 'whatsapp', $2, '100200400', 'connected') RETURNING id`,
      [workspaceA, `pn-inbox-${suffix}`],
    );
    channelA = channels[0]!.id;

    const { rows: users } = await admin.query<{ id: string }>(
      `INSERT INTO app_user (workspace_id, email, name, role)
       VALUES ($1, $2, 'Priya', 'staff') RETURNING id`,
      [workspaceA, `priya-${suffix}@example.com`],
    );
    staffA = users[0]!.id;

    conversationA = await newConversation();
  });

  after(async () => {
    await pool?.end();
    await admin?.end();
  });

  // --- 1.3.2: the AI is silent after a takeover ------------------------------

  it('refuses an AI reply on a conversation a staff member is holding', async () => {
    const conversationId = await newConversation();

    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        UPDATE conversation
           SET state = 'staff_handling', ai_enabled = false,
               taken_over_at = now(), taken_over_by = ${staffA},
               handover_reason = 'staff_initiated', staff_last_activity_at = now()
         WHERE id = ${conversationId}
      `);
    });

    // This is the backstop for a job queued before the takeover and run
    // after it: the application also checks, but the database refuses.
    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO message (workspace_id, conversation_id, direction, kind, body)
          VALUES (${workspaceA}, ${conversationId}, 'outbound', 'ai_reply', 'Hello!')
        `),
      ),
      dbError(/held by a staff member/),
      'the AI must not be able to speak over a human',
    );
  });

  it('still allows the staff member to reply while holding it', async () => {
    const conversationId = await newConversation();

    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        UPDATE conversation
           SET state = 'staff_handling', ai_enabled = false,
               taken_over_at = now(), taken_over_by = ${staffA},
               handover_reason = 'staff_initiated', staff_last_activity_at = now()
         WHERE id = ${conversationId}
      `);

      const sent = await tx.execute(sql`
        INSERT INTO message (workspace_id, conversation_id, direction, kind, body)
        VALUES (${workspaceA}, ${conversationId}, 'outbound', 'staff_reply', 'On my way')
        RETURNING id
      `);

      assert.equal(sent.rows.length, 1);
    });
  });

  it('lets the AI speak again once the conversation is handed back', async () => {
    const conversationId = await newConversation();

    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        UPDATE conversation
           SET state = 'staff_handling', ai_enabled = false,
               taken_over_at = now(), taken_over_by = ${staffA},
               handover_reason = 'staff_initiated', staff_last_activity_at = now()
         WHERE id = ${conversationId}
      `);

      // The hand-back: the button a staff member presses when they step
      // away, and what the sweep does for them if they forget.
      await tx.execute(sql`
        UPDATE conversation
           SET state = 'ai_active', ai_enabled = true,
               taken_over_at = NULL, taken_over_by = NULL, handover_reason = NULL,
               returned_to_ai_at = now(), return_reason = 'staff_idle'
         WHERE id = ${conversationId}
      `);

      const sent = await tx.execute(sql`
        INSERT INTO message (workspace_id, conversation_id, direction, kind, body,
                             confidence, model_used)
        VALUES (${workspaceA}, ${conversationId}, 'outbound', 'ai_reply', 'Still here to help',
                0.880, 'test-model')
        RETURNING id
      `);

      assert.equal(sent.rows.length, 1, 'the customer is answered again rather than left waiting');
    });
  });

  it('refuses a conversation that is held by nobody', async () => {
    const conversationId = await newConversation();

    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          UPDATE conversation
             SET state = 'staff_handling', ai_enabled = false, taken_over_at = now()
           WHERE id = ${conversationId}
        `),
      ),
      dbError(/conversation_takeover_shape/),
      'a held conversation must name its holder',
    );
  });

  it('refuses a takeover that leaves the AI switched on', async () => {
    const conversationId = await newConversation();

    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          UPDATE conversation
             SET state = 'staff_handling', ai_enabled = true,
                 taken_over_at = now(), taken_over_by = ${staffA}
           WHERE id = ${conversationId}
        `),
      ),
      // Two constraints forbid this: the one added with the inbox, and
      // conversation_takeover_disables_ai from the original schema. Either
      // refusal is the right outcome.
      dbError(/takeover/),
    );
  });

  // --- 1.3.3: drafts ----------------------------------------------------------

  it('allows only one pending draft per conversation', async () => {
    const conversationId = await newConversation();

    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        INSERT INTO draft_reply (workspace_id, conversation_id, body, confidence, model_used)
        VALUES (${workspaceA}, ${conversationId}, 'We open at 10.', 0.910, 'test-model')
      `);
    });

    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO draft_reply (workspace_id, conversation_id, body)
          VALUES (${workspaceA}, ${conversationId}, 'A second opinion')
        `),
      ),
      dbError(/draft_pending_per_conversation/),
      'two drafts would let a staff member send both answers',
    );
  });

  it('allows a new draft once the previous one has been decided', async () => {
    const conversationId = await newConversation();

    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        INSERT INTO draft_reply (workspace_id, conversation_id, body)
        VALUES (${workspaceA}, ${conversationId}, 'First attempt')
      `);

      await tx.execute(sql`
        UPDATE draft_reply SET state = 'rejected', decided_at = now()
         WHERE conversation_id = ${conversationId} AND state = 'pending'
      `);

      const second = await tx.execute(sql`
        INSERT INTO draft_reply (workspace_id, conversation_id, body)
        VALUES (${workspaceA}, ${conversationId}, 'Second attempt')
        RETURNING id
      `);

      assert.equal(second.rows.length, 1);
    });
  });

  it('refuses a draft marked sent without the message it became', async () => {
    const conversationId = await newConversation();

    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO draft_reply (workspace_id, conversation_id, body, state, decided_at)
          VALUES (${workspaceA}, ${conversationId}, 'Sent, allegedly', 'approved', now())
        `),
      ),
      dbError(/draft_sent_shape/),
      'an approved draft must point at the message, or the transcript and the draft disagree',
    );
  });

  // --- 1.3.4: notes -----------------------------------------------------------

  it('keeps notes append-only', async () => {
    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        INSERT INTO conversation_note (workspace_id, conversation_id, author_id, body)
        VALUES (${workspaceA}, ${conversationA}, ${staffA}, 'Asked for a Saturday slot')
      `);
    });

    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          UPDATE conversation_note SET body = 'Something else'
           WHERE conversation_id = ${conversationA}
        `),
      ),
      dbError(/append-only/),
      'a note rewritten after the fact is worthless as a record',
    );
  });

  // --- 1.3.5: alerts ----------------------------------------------------------

  it('raises the same open alert only once', async () => {
    const conversationId = await newConversation();

    const raise = async () =>
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO conversation_alert (workspace_id, conversation_id, kind)
          VALUES (${workspaceA}, ${conversationId}, 'waiting_too_long')
          ON CONFLICT DO NOTHING
          RETURNING id
        `),
      );

    const first = await raise();
    const second = await raise();

    assert.equal(first.rows.length, 1);
    assert.equal(
      second.rows.length,
      0,
      'a sweep running every minute must not produce sixty alerts an hour',
    );
  });

  it('allows the alert to be raised again after it has been resolved', async () => {
    const conversationId = await newConversation();

    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        INSERT INTO conversation_alert (workspace_id, conversation_id, kind)
        VALUES (${workspaceA}, ${conversationId}, 'staff_idle')
      `);

      await tx.execute(sql`
        UPDATE conversation_alert SET state = 'resolved', resolved_at = now()
         WHERE conversation_id = ${conversationId}
      `);

      const again = await tx.execute(sql`
        INSERT INTO conversation_alert (workspace_id, conversation_id, kind)
        VALUES (${workspaceA}, ${conversationId}, 'staff_idle')
        RETURNING id
      `);

      assert.equal(again.rows.length, 1, 'a problem that returns must be able to alert again');
    });
  });

  // --- Settings ----------------------------------------------------------------

  it('refuses inbox settings that would release a takeover before alerting', async () => {
    await assert.rejects(
      admin.query(
        `UPDATE workspace
            SET inbox_settings = jsonb_build_object(
              'waitingAlertMinutes', 5, 'staffIdleAlertMinutes', 20,
              'autoReturnToAi', true, 'autoReturnMinutes', 10)
          WHERE id = $1`,
        [workspaceA],
      ),
      dbError(/workspace_inbox_settings_shape/),
      'returning before anyone has been told would hand the chat back silently',
    );
  });

  it('refuses a zero auto-return window', async () => {
    await assert.rejects(
      admin.query(
        `UPDATE workspace
            SET inbox_settings = jsonb_build_object(
              'waitingAlertMinutes', 5, 'staffIdleAlertMinutes', 5,
              'autoReturnToAi', true, 'autoReturnMinutes', 0)
          WHERE id = $1`,
        [workspaceA],
      ),
      dbError(/workspace_inbox_settings_shape/),
    );
  });
});
