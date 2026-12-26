/**
 * Seed a workspace and two people to sign in as, for local development.
 *
 * This writes a known password into a database, so it refuses to run unless
 * the host is plainly a local one and NODE_ENV is not production. That guard
 * is the point of the script having its own file rather than living behind a
 * flag on a real migration.
 *
 *   pnpm db:seed:dev
 *
 * Re-running it is safe: the workspace is matched on its slug and the people
 * on their email, and both are updated rather than duplicated.
 */
import { Algorithm, hash as argon2Hash } from '@node-rs/argon2';
import { Client } from 'pg';

/** Every insert here uses RETURNING, so a missing row means a broken query. */
function one<T>(rows: readonly T[], what: string): T {
  const row = rows[0];
  if (!row) throw new Error(`Expected ${what} to come back from the database.`);
  return row;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'host.docker.internal']);

const SLUG = 'demo-salon';

/**
 * InfluCon's own workspace.
 *
 * An InfluCon operator holds an `app_user` row like anybody else, and that
 * row belongs to exactly one workspace — so the platform's own staff need a
 * workspace of their own rather than an account squatting inside a
 * customer's. Nothing here has channels, conversations or an assistant; it
 * exists so that provisioning and support have somewhere to sign in from
 * and somewhere to write their audit entries.
 */
const INFLUCON_SLUG = 'influcon';
const PASSWORD = 'Register-Demo-2026';

const PEOPLE = [
  { email: 'owner@demo.test', name: 'Asha Rao', role: 'owner' },
  { email: 'staff@demo.test', name: 'Imran Qureshi', role: 'staff' },
] as const;

const INFLUCON_PEOPLE = [
  { email: 'admin@influcon.test', name: 'InfluCon Operations', role: 'influcon_admin' },
] as const;

function migratorUrl(): string {
  const url = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error('Set DATABASE_URL (or DATABASE_MIGRATION_URL) before seeding.');

  if (process.env.NODE_ENV === 'production') {
    throw new Error('This seed writes a known password. It will not run with NODE_ENV=production.');
  }

  const host = new URL(url).hostname;
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`This seed only runs against a local database. Refusing host "${host}".`);
  }

  return url;
}

async function main(): Promise<void> {
  const client = new Client({ connectionString: migratorUrl() });
  await client.connect();

  try {
    await client.query('begin');

    const workspace = await client.query<{ id: string }>(
      `insert into workspace (name, slug, status)
       values ($1, $2, 'active')
       on conflict (slug) do update set name = excluded.name, status = 'active'
       returning id`,
      ['Demo Salon', SLUG],
    );
    const workspaceId = one(workspace.rows, 'the workspace').id;

    const passwordHash = await argon2Hash(PASSWORD, {
      algorithm: Algorithm.Argon2id,
      memoryCost: 65_536,
      timeCost: 3,
      parallelism: 1,
      outputLen: 32,
    });

    for (const person of PEOPLE) {
      await client.query(
        `insert into app_user (workspace_id, email, name, role, password_hash)
         values ($1, $2, $3, $4::user_role, $5)
         on conflict (workspace_id, email) do update
           set name = excluded.name,
               role = excluded.role,
               password_hash = excluded.password_hash,
               failed_login_count = 0,
               locked_until = null,
               deactivated_at = null`,
        [workspaceId, person.email, person.name, person.role, passwordHash],
      );
    }

    await seedConversations(client, workspaceId);

    // InfluCon's own workspace, and the operator who onboards customers.
    const influcon = await client.query<{ id: string }>(
      `insert into workspace (name, slug, status)
       values ($1, $2, 'active')
       on conflict (slug) do update set name = excluded.name, status = 'active'
       returning id`,
      ['InfluCon', INFLUCON_SLUG],
    );
    const influconId = one(influcon.rows, "InfluCon's workspace").id;

    for (const person of INFLUCON_PEOPLE) {
      await client.query(
        `insert into app_user (workspace_id, email, name, role, password_hash)
         values ($1, $2, $3, $4::user_role, $5)
         on conflict (workspace_id, email) do update
           set name = excluded.name,
               role = excluded.role,
               password_hash = excluded.password_hash,
               failed_login_count = 0,
               locked_until = null,
               deactivated_at = null`,
        [influconId, person.email, person.name, person.role, passwordHash],
      );
    }

    await client.query('commit');

    console.log(`Workspace "${SLUG}" ready (${workspaceId}).`);
    for (const person of PEOPLE) {
      console.log(`  ${person.role.padEnd(14)}  ${person.email.padEnd(22)}  ${PASSWORD}`);
    }
    console.log(`Workspace "${INFLUCON_SLUG}" ready (${influconId}).`);
    for (const person of INFLUCON_PEOPLE) {
      console.log(`  ${person.role.padEnd(14)}  ${person.email.padEnd(22)}  ${PASSWORD}`);
    }
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------------------
// A few conversations, so the inbox is not an empty screen.
//
// One waiting a long time, one just arrived, one already held by a staff
// member, one closed. Between them they exercise every state the queue
// draws differently — which is the only way to see whether it reads.
// ---------------------------------------------------------------------------

interface Script {
  readonly contact: string;
  readonly phone: string;
  readonly state: 'ai_active' | 'staff_handling' | 'closed';
  /** Minutes ago the customer's last message arrived. */
  readonly waitingMinutes: number | null;
  readonly turns: readonly { readonly who: 'customer' | 'ai' | 'staff'; readonly body: string }[];
}

const SCRIPTS: readonly Script[] = [
  {
    contact: 'Priya Menon',
    phone: '+919810000001',
    state: 'ai_active',
    waitingMinutes: 23,
    turns: [
      { who: 'customer', body: 'Hi, do you have anything free on Saturday morning?' },
      { who: 'ai', body: 'We do — 9:30 and 11:00 are open on Saturday. Which suits you better?' },
      { who: 'customer', body: 'Can I bring my daughter along for the 11 one? She is 9.' },
    ],
  },
  {
    contact: 'Rahul Shetty',
    phone: '+919810000002',
    state: 'ai_active',
    waitingMinutes: 2,
    turns: [{ who: 'customer', body: 'what time do you close today' }],
  },
  {
    contact: 'Fatima Sheikh',
    phone: '+919810000003',
    state: 'staff_handling',
    waitingMinutes: 7,
    turns: [
      { who: 'customer', body: 'I was charged twice for the package yesterday.' },
      { who: 'staff', body: 'I am sorry about that — let me check the payment now.' },
      { who: 'customer', body: 'Thank you. The second one shows as 2,400 on my statement.' },
    ],
  },
  {
    contact: 'Deepak Nair',
    phone: '+919810000004',
    state: 'closed',
    waitingMinutes: null,
    turns: [
      { who: 'customer', body: 'Is parking available?' },
      { who: 'ai', body: 'Yes — free parking behind the building, entrance on 4th Cross.' },
      { who: 'customer', body: 'Great, thanks!' },
    ],
  },
];

async function seedConversations(client: Client, workspaceId: string): Promise<void> {
  const channel = await client.query<{ id: string }>(
    `insert into channel (workspace_id, kind, external_account_id, display_name, status)
     values ($1, 'whatsapp', 'demo-waba-number', 'Demo Salon WhatsApp', 'connected')
     on conflict (kind, external_account_id) do update
       set display_name = excluded.display_name, status = 'connected'
     returning id`,
    [workspaceId],
  );
  const channelId = one(channel.rows, 'the WhatsApp channel').id;

  // A website widget too, so the embed snippet can be looked at on a real
  // page. The key is fixed rather than random: a dev seed that prints a
  // different URL every run is a dev seed nobody bookmarks.
  const widget = await client.query<{ id: string; widget_public_key: string }>(
    `insert into channel (workspace_id, kind, external_account_id, display_name, status,
                          widget_public_key, allowed_origins)
     values ($1, 'web_widget', 'demo-website', 'Demo Salon website', 'connected',
             'pk_demosalonlocal01', array['http://localhost:3000'])
     on conflict (kind, external_account_id) do update
       set status = 'connected', allowed_origins = excluded.allowed_origins
     returning id, widget_public_key`,
    [workspaceId],
  );
  console.log(
    `  widget snippet: <script src="http://localhost:4000/widget/embed/${
      one(widget.rows, 'the website channel').widget_public_key
    }.js" defer></script>`,
  );

  const staff = await client.query<{ id: string }>(
    `select id from app_user where workspace_id = $1 and role = 'staff' limit 1`,
    [workspaceId],
  );
  const staffId = staff.rows[0]?.id ?? null;

  for (const script of SCRIPTS) {
    const contact = await client.query<{ id: string }>(
      `insert into contact (workspace_id, phone, name, language)
       values ($1, $2, $3, 'en')
       on conflict (workspace_id, phone) do update set name = excluded.name
       returning id`,
      [workspaceId, script.phone, script.contact],
    );
    const contactId = one(contact.rows, 'the contact').id;

    const held = script.state === 'staff_handling';
    const waiting =
      script.waitingMinutes === null
        ? null
        : `now() - make_interval(mins => ${script.waitingMinutes})`;

    const conversation = await client.query<{ id: string }>(
      `insert into conversation (
         workspace_id, contact_id, channel_id, state, ai_enabled,
         assigned_to, taken_over_at, taken_over_by, handover_reason, handover_count,
         staff_last_activity_at, last_customer_message_at, awaiting_reply_since,
         last_message_at, closed_at
       )
       values (
         $1, $2, $3, $4::conversation_state, $5,
         $6, ${held ? 'now() - make_interval(mins => 20)' : 'null'}, $6,
         ${held ? "'refund_or_complaint'::handover_reason" : 'null'}, ${held ? 1 : 0},
         ${held ? 'now() - make_interval(mins => 18)' : 'null'},
         ${waiting ?? 'now() - make_interval(mins => 90)'}, ${waiting ?? 'null'},
         ${waiting ?? 'now()'},
         ${script.state === 'closed' ? 'now() - make_interval(mins => 90)' : 'null'}
       )
       -- Every field of the takeover shape, not just the state.
       --
       -- The worker releases an idle takeover on its own, which clears
       -- \`taken_over_at\` and turns the AI back on. Restoring only the state
       -- then rebuilt a row that says "a person is holding this" with
       -- nothing holding it, and \`conversation_takeover_shape\` rejected it
       -- — so re-seeding a database the worker had touched failed, despite
       -- this script promising that re-running is safe.
       on conflict (contact_id, channel_id) do update
         set state          = excluded.state,
             ai_enabled     = excluded.ai_enabled,
             assigned_to    = excluded.assigned_to,
             taken_over_at  = excluded.taken_over_at,
             taken_over_by  = excluded.taken_over_by,
             handover_reason = excluded.handover_reason,
             handover_count  = excluded.handover_count,
             staff_last_activity_at = excluded.staff_last_activity_at,
             closed_at      = excluded.closed_at
       returning id`,
      [workspaceId, contactId, channelId, script.state, !held, held ? staffId : null],
    );
    const conversationId = one(conversation.rows, 'the conversation').id;

    const existing = await client.query<{ count: string }>(
      'select count(*) from message where conversation_id = $1',
      [conversationId],
    );
    if (Number(one(existing.rows, 'a message count').count) > 0) continue;

    let minutesAgo = script.turns.length * 6;
    for (const turn of script.turns) {
      const inbound = turn.who === 'customer';
      await client.query(
        `insert into message (
           workspace_id, conversation_id, direction, kind, body,
           confidence, model_used, delivery_status, sent_at, created_at
         )
         values (
           $1, $2, $3::message_direction, $4::message_kind, $5,
           $6, $7, 'delivered',
           now() - make_interval(mins => ${minutesAgo}),
           now() - make_interval(mins => ${minutesAgo})
         )`,
        [
          workspaceId,
          conversationId,
          inbound ? 'inbound' : 'outbound',
          inbound ? 'customer' : turn.who === 'ai' ? 'ai_reply' : 'staff_reply',
          turn.body,
          turn.who === 'ai' ? '0.910' : null,
          turn.who === 'ai' ? 'seed' : null,
        ],
      );
      minutesAgo -= 6;
    }
  }

  console.log(`  ${SCRIPTS.length} conversations ready.`);
}

await main();
