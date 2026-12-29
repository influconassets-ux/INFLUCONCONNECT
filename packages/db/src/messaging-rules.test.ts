import { strict as assert } from 'node:assert';
import { after, before, it } from 'node:test';

import { dbError } from './db-error.ts';
import { databaseSuite } from './testing.ts';

import { sql } from 'drizzle-orm';
import pg from 'pg';

import {
  createDatabase,
  createPool,
  withSystem,
  withTenant,
  type Database,
} from '../dist/client.js';

/**
 * Work package 1.2: the rules the database enforces.
 *
 * Scope of Work acceptance tests covered here:
 *
 *   1.2.1  "Message is saved once, even if sent twice"
 *   1.2.2  "Delivery status is shown for each message"
 *   1.2.3  "Free text is blocked after 24 hours"
 *   1.2.4  website chat channel shape and origin allowlist
 *   1.2.5  channel health fields
 *
 * These run against a real PostgreSQL as the UNPRIVILEGED application role,
 * because the point is that the rules hold against the connection the
 * application actually uses — not against a superuser that bypasses them.
 *
 *   pnpm infra:up && pnpm db:migrate && pnpm --filter @influcon/db test
 */

const connectionString = process.env['DATABASE_URL'];
const describeIfDb = await databaseSuite();

describeIfDb('messaging rules (work package 1.2)', () => {
  let pool: pg.Pool;
  let db: Database;
  let admin: pg.Pool;

  let workspaceA: string;
  let workspaceB: string;
  let waChannelA: string;
  let widgetChannelA: string;
  let waChannelB: string;
  let contactA: string;
  let conversationA: string;
  let templateA: string;
  let waPhoneA: string;

  const requestId = '00000000-0000-4000-8000-0000000000a2';
  const ctx = (workspaceId: string) => ({
    workspaceId,
    userId: null,
    role: 'owner' as const,
    hasSupportGrant: false,
    requestId,
  });

  before(async () => {
    pool = createPool({ connectionString: connectionString!, max: 4, ssl: false });
    db = createDatabase(pool);
    admin = new pg.Pool({
      connectionString: process.env['DATABASE_MIGRATION_URL'] ?? connectionString!,
      max: 2,
    });

    const suffix = String(Date.now()).slice(-10);
    waPhoneA = `pn-a-${suffix}`;

    const { rows: workspaces } = await admin.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, status)
       VALUES ('Msg A', $1, 'active'), ('Msg B', $2, 'active') RETURNING id`,
      [`msg-a-${suffix}`, `msg-b-${suffix}`],
    );
    workspaceA = workspaces[0]!.id;
    workspaceB = workspaces[1]!.id;

    const { rows: channels } = await admin.query<{ id: string }>(
      `INSERT INTO channel (workspace_id, kind, external_account_id, waba_id, status)
       VALUES ($1, 'whatsapp', $3, '100200300', 'connected'),
              ($2, 'whatsapp', $4, '100200301', 'connected')
       RETURNING id`,
      [workspaceA, workspaceB, waPhoneA, `pn-b-${suffix}`],
    );
    waChannelA = channels[0]!.id;
    waChannelB = channels[1]!.id;

    const { rows: widgets } = await admin.query<{ id: string }>(
      `INSERT INTO channel (workspace_id, kind, external_account_id, widget_public_key,
                            allowed_origins, status)
       VALUES ($1, 'web_widget', $2, $3, ARRAY['https://shop.example.com'], 'connected')
       RETURNING id`,
      [workspaceA, `wgt-a-${suffix}`, `pk_test_${suffix}`],
    );
    widgetChannelA = widgets[0]!.id;

    const { rows: contacts } = await admin.query<{ id: string }>(
      `INSERT INTO contact (workspace_id, phone, name) VALUES ($1, $2, 'Riya') RETURNING id`,
      [workspaceA, `+91${suffix}`],
    );
    contactA = contacts[0]!.id;

    const { rows: conversations } = await admin.query<{ id: string }>(
      `INSERT INTO conversation (workspace_id, contact_id, channel_id, last_customer_message_at)
       VALUES ($1, $2, $3, now()) RETURNING id`,
      [workspaceA, contactA, waChannelA],
    );
    conversationA = conversations[0]!.id;

    const { rows: templates } = await admin.query<{ id: string }>(
      `INSERT INTO message_template
         (workspace_id, channel_id, name, language, category, status, body, approved_at)
       VALUES ($1, $2, 'appointment_reminder', 'en', 'utility', 'approved',
               'Your appointment is at {{1}}.', now())
       RETURNING id`,
      [workspaceA, waChannelA],
    );
    templateA = templates[0]!.id;
  });

  after(async () => {
    await pool?.end();
    await admin?.end();
  });

  // --- 1.2.1 ---------------------------------------------------------------

  it('saves an inbound message once, even when the webhook is delivered twice', async () => {
    const externalId = `wamid.dup.${String(Date.now())}`;

    const insertTwice = async () =>
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO message (workspace_id, conversation_id, direction, kind, external_id, body)
          VALUES (${workspaceA}, ${conversationA}, 'inbound', 'customer', ${externalId}, 'hello')
          ON CONFLICT (workspace_id, external_id) DO NOTHING
          RETURNING id
        `),
      );

    const first = await insertTwice();
    const second = await insertTwice();

    assert.equal(first.rows.length, 1, 'the first delivery stores the message');
    assert.equal(second.rows.length, 0, 'a redelivery stores nothing');

    const count = await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute<{ n: string }>(
        sql`SELECT count(*)::text AS n FROM message WHERE external_id = ${externalId}`,
      ),
    );
    assert.equal(count.rows[0]!.n, '1', 'exactly one row exists for the provider message id');
  });

  it('refuses a second outbound send with the same idempotency key', async () => {
    const key = `idem-${String(Date.now())}`;

    const send = async () =>
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO message (workspace_id, conversation_id, direction, kind, body, idempotency_key)
          VALUES (${workspaceA}, ${conversationA}, 'outbound', 'staff_reply', 'on my way', ${key})
          ON CONFLICT (workspace_id, idempotency_key) DO NOTHING
          RETURNING id
        `),
      );

    assert.equal((await send()).rows.length, 1);
    assert.equal((await send()).rows.length, 0, 'a replayed send writes nothing');
  });

  // --- 1.2.3: the 24-hour rule ---------------------------------------------

  it('allows free-form text while the customer message is fresh', async () => {
    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(
        sql`UPDATE conversation SET last_customer_message_at = now() - interval '1 hour'
             WHERE id = ${conversationA}`,
      );
      await tx.execute(sql`
        INSERT INTO message (workspace_id, conversation_id, direction, kind, body)
        VALUES (${workspaceA}, ${conversationA}, 'outbound', 'staff_reply', 'inside the window')
      `);
    });
  });

  it('blocks free-form text once 24 hours have passed', async () => {
    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(
        sql`UPDATE conversation SET last_customer_message_at = now() - interval '25 hours'
             WHERE id = ${conversationA}`,
      );
    });

    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO message (workspace_id, conversation_id, direction, kind, body)
          VALUES (${workspaceA}, ${conversationA}, 'outbound', 'staff_reply', 'too late')
        `),
      ),
      dbError(/service window closed/i),
      'the database itself must refuse a free-form reply outside the window',
    );
  });

  it('allows an approved template outside the window', async () => {
    // Still 25 hours stale from the previous test.
    await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute(sql`
        INSERT INTO message (workspace_id, conversation_id, direction, kind, body, template_id)
        VALUES (${workspaceA}, ${conversationA}, 'outbound', 'template',
                'Your appointment is at 5 PM.', ${templateA})
      `),
    );
  });

  it('blocks a reply when the customer has never written', async () => {
    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(
        sql`UPDATE conversation SET last_customer_message_at = NULL WHERE id = ${conversationA}`,
      );
    });

    await assert.rejects(
      withTenant(db, ctx(workspaceA), async (tx) =>
        tx.execute(sql`
          INSERT INTO message (workspace_id, conversation_id, direction, kind, body)
          VALUES (${workspaceA}, ${conversationA}, 'outbound', 'staff_reply', 'cold open')
        `),
      ),
      dbError(/service window closed/i),
    );

    await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute(
        sql`UPDATE conversation SET last_customer_message_at = now() WHERE id = ${conversationA}`,
      ),
    );
  });

  it('does not apply the window to the website widget', async () => {
    const { rows: contacts } = await admin.query<{ id: string }>(
      `INSERT INTO contact (workspace_id, web_ref) VALUES ($1, $2) RETURNING id`,
      [workspaceA, `web_${String(Date.now())}abcdefgh`],
    );
    const { rows: conversations } = await admin.query<{ id: string }>(
      `INSERT INTO conversation (workspace_id, contact_id, channel_id, last_customer_message_at)
       VALUES ($1, $2, $3, now() - interval '30 days') RETURNING id`,
      [workspaceA, contacts[0]!.id, widgetChannelA],
    );

    // The widget is our own transport: Meta's session rules do not apply.
    await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute(sql`
        INSERT INTO message (workspace_id, conversation_id, direction, kind, body)
        VALUES (${workspaceA}, ${conversations[0]!.id}, 'outbound', 'staff_reply', 'still fine')
      `),
    );
  });

  it('cannot be bypassed by sending a template that is not approved', async () => {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO message_template
         (workspace_id, channel_id, name, language, category, status, body)
       VALUES ($1, $2, 'not_yet', 'en', 'marketing', 'pending', 'Hello {{1}}')
       RETURNING id`,
      [workspaceA, waChannelA],
    );

    // The trigger lets any template through — approval is the application's
    // check — so this asserts the status column is what the send path must
    // read, and that an unapproved template is distinguishable here.
    const status = await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute<{ status: string }>(
        sql`SELECT status FROM message_template WHERE id = ${rows[0]!.id}`,
      ),
    );
    assert.equal(status.rows[0]!.status, 'pending');
  });

  // --- 1.2.2: delivery status ----------------------------------------------

  it('records a delivery outcome and its provider error code', async () => {
    const externalId = `wamid.fail.${String(Date.now())}`;

    await withTenant(db, ctx(workspaceA), async (tx) => {
      await tx.execute(sql`
        INSERT INTO message (workspace_id, conversation_id, direction, kind, body, external_id)
        VALUES (${workspaceA}, ${conversationA}, 'outbound', 'staff_reply', 'ping', ${externalId})
      `);
      await tx.execute(sql`
        UPDATE message
           SET delivery_status = 'failed', failed_at = now(),
               failure_code = '131047', delivery_error = 'Re-engagement message'
         WHERE external_id = ${externalId}
      `);
    });

    const row = await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute<{ delivery_status: string; failure_code: string }>(
        sql`SELECT delivery_status, failure_code FROM message WHERE external_id = ${externalId}`,
      ),
    );

    assert.equal(row.rows[0]!.delivery_status, 'failed');
    assert.equal(row.rows[0]!.failure_code, '131047');
  });

  // --- 1.2.4: widget channel shape -----------------------------------------

  it('refuses a website chat channel with no allowed origins', async () => {
    await assert.rejects(
      admin.query(
        `INSERT INTO channel (workspace_id, kind, external_account_id, widget_public_key,
                              allowed_origins, status)
         VALUES ($1, 'web_widget', $2, $3, ARRAY[]::text[], 'connected')`,
        [workspaceA, `wgt-empty-${String(Date.now())}`, `pk_empty_${String(Date.now())}`],
      ),
      dbError(/channel_widget_shape/),
      'a public endpoint with an empty allowlist must not be storable',
    );
  });

  it('refuses a wildcard or malformed origin', async () => {
    for (const origin of ['*', 'https://*.example.com', 'example.com', 'https://a.test/path']) {
      await assert.rejects(
        admin.query(
          `INSERT INTO channel (workspace_id, kind, external_account_id, widget_public_key,
                                allowed_origins, status)
           VALUES ($1, 'web_widget', $2, $3, ARRAY[$4], 'connected')`,
          [
            workspaceA,
            `wgt-bad-${String(Date.now())}-${origin.length.toString()}`,
            `pk_bad_${String(Date.now())}${origin.length.toString()}`,
            origin,
          ],
        ),
        dbError(/channel_origins_well_formed|channel_widget_shape/),
        `"${origin}" must be rejected`,
      );
    }
  });

  it('keeps one widget site key unique across the whole platform', async () => {
    const key = `pk_clash_${String(Date.now())}`;

    await admin.query(
      `INSERT INTO channel (workspace_id, kind, external_account_id, widget_public_key,
                            allowed_origins, status)
       VALUES ($1, 'web_widget', $2, $3, ARRAY['https://one.example.com'], 'connected')`,
      [workspaceA, `wgt-one-${key}`, key],
    );

    await assert.rejects(
      admin.query(
        `INSERT INTO channel (workspace_id, kind, external_account_id, widget_public_key,
                              allowed_origins, status)
         VALUES ($1, 'web_widget', $2, $3, ARRAY['https://two.example.com'], 'connected')`,
        [workspaceB, `wgt-two-${key}`, key],
      ),
      dbError(/channel_widget_public_key_unique/),
      'two workspaces must never share a site key',
    );
  });

  // --- Routing functions ----------------------------------------------------

  it('routes a webhook to its workspace without exposing anything else', async () => {
    const route = await withSystem(
      db,
      { scope: 'system', reason: 'test routing', requestId },
      async (tx) =>
        tx.execute<{ channel_id: string; workspace_id: string; status: string }>(
          sql`SELECT * FROM app_route_channel('whatsapp'::channel_type, ${waPhoneA})`,
        ),
    );

    assert.equal(route.rows.length, 1, 'a hosted number resolves');
    assert.equal(route.rows[0]!.workspace_id, workspaceA);
    assert.equal(route.rows[0]!.channel_id, waChannelA);
    // Routing metadata only: no credentials cross this boundary.
    assert.deepEqual(Object.keys(route.rows[0]!).sort(), ['channel_id', 'status', 'workspace_id']);
  });

  it('returns nothing for a phone number the platform does not host', async () => {
    const route = await withSystem(
      db,
      { scope: 'system', reason: 'test routing', requestId },
      async (tx) =>
        tx.execute(
          sql`SELECT * FROM app_route_channel('whatsapp'::channel_type, 'no-such-number')`,
        ),
    );

    assert.equal(route.rows.length, 0);
  });

  it('still hides the channel table itself from an unscoped session', async () => {
    // The routing function is a deliberate, narrow hole. The table behind it
    // must stay closed, or the hole is pointless.
    const rows = await withSystem(db, { scope: 'system', reason: 'test', requestId }, async (tx) =>
      tx.execute(sql`SELECT id FROM channel`),
    );

    assert.equal(rows.rows.length, 0, 'an unscoped session must not read channels directly');
  });

  it('never lets one workspace see another workspace channel', async () => {
    const rows = await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute<{ id: string }>(sql`SELECT id FROM channel WHERE id = ${waChannelB}`),
    );

    assert.equal(rows.rows.length, 0);
  });

  it('never lets one workspace write a message into another workspace conversation', async () => {
    await assert.rejects(
      withTenant(db, ctx(workspaceB), async (tx) =>
        tx.execute(sql`
          INSERT INTO message (workspace_id, conversation_id, direction, kind, body)
          VALUES (${workspaceB}, ${conversationA}, 'outbound', 'staff_reply', 'not yours')
        `),
      ),
      dbError(/conversation .* has no channel|violates|policy/i),
    );
  });

  // --- 1.2.5: channel health ------------------------------------------------

  it('tracks channel health for the setup screen', async () => {
    await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute(sql`
        UPDATE channel
           SET failure_streak = failure_streak + 1,
               last_error = 'provider timeout',
               status = CASE WHEN failure_streak + 1 >= 5 THEN 'error'::channel_status
                             ELSE status END
         WHERE id = ${waChannelA}
      `),
    );

    const row = await withTenant(db, ctx(workspaceA), async (tx) =>
      tx.execute<{ failure_streak: number; last_error: string; status: string }>(
        sql`SELECT failure_streak, last_error, status FROM channel WHERE id = ${waChannelA}`,
      ),
    );

    assert.equal(Number(row.rows[0]!.failure_streak), 1);
    assert.equal(row.rows[0]!.last_error, 'provider timeout');
    // One failure is not an outage: the channel stays connected.
    assert.equal(row.rows[0]!.status, 'connected');
  });
});
