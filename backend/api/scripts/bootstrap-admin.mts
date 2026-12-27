/**
 * Create the first InfluCon operator in an empty database.
 *
 *   node --experimental-strip-types scripts/bootstrap-admin.mts <email> "<name>"
 *
 * Why this exists separately from `seed-dev.mts`: that script writes a known
 * password and refuses, correctly, to run anywhere but a local host. So a
 * freshly provisioned production database has no InfluCon operator, nobody
 * can sign in to the console, and nobody can onboard the first customer. The
 * platform is complete and unreachable.
 *
 * What makes this one safe to point at a real database:
 *
 *  - The password is generated here, shown once, and never stored in
 *    plaintext or written to a file. There is no route that reads it back.
 *  - It refuses to run if an InfluCon operator already exists. This is a way
 *    to open the first door, not a way to mint operators afterwards — those
 *    are added from inside the console, where the act is attributable.
 *  - It writes nothing else. No demo workspace, no sample conversations, no
 *    content for an assistant to answer from. A production database should
 *    begin empty and fill up with real things.
 */

import { randomBytes } from 'node:crypto';

import { Algorithm, hash as argon2Hash } from '@node-rs/argon2';
import { Client } from 'pg';

/** InfluCon's own workspace: operators hold a user row like anybody else. */
const INFLUCON_SLUG = 'influcon';

/**
 * A password nobody has to type twice.
 *
 * Four groups of four from an unambiguous alphabet: no O/0, no I/l/1. It is
 * read off a screen and typed into another, often over a phone call, and a
 * character that looks like another character is how that goes wrong.
 */
function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(16);
  const chars = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]);
  return [0, 4, 8, 12].map((start) => chars.slice(start, start + 4).join('')).join('-');
}

function usage(): never {
  console.error('Usage: bootstrap-admin.mts <email> "<name>"');
  console.error('Example: bootstrap-admin.mts ops@influcon.in "InfluCon Operations"');
  process.exit(2);
}

async function main(): Promise<void> {
  const [email, name] = process.argv.slice(2);
  if (!email || !name) usage();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    console.error(`"${email}" does not look like an email address.`);
    process.exit(2);
  }

  // The migration role, because this writes rows that row-level security
  // would otherwise hide from the application's own role.
  const url = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error('Set DATABASE_MIGRATION_URL (or DATABASE_URL) first.');

  const client = new Client({
    connectionString: url,
    ...(process.env.DATABASE_SSL === 'true' ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  await client.connect();

  try {
    await client.query('begin');

    // One door, once. An operator who can already sign in has the console,
    // and the console records who added whom; a script run from a laptop
    // records nothing.
    const existing = await client.query<{ email: string }>(
      `select email from app_user
        where role = 'influcon_admin' and deactivated_at is null
        limit 1`,
    );
    const alreadyThere = existing.rows[0];
    if (alreadyThere) {
      console.error(
        `An InfluCon operator already exists (${alreadyThere.email}).\n` +
          'Add further operators from the console, where the action is attributable.\n' +
          'To replace a lost password, use the console or reset it directly.',
      );
      await client.query('rollback');
      process.exit(1);
    }

    const workspace = await client.query<{ id: string }>(
      `insert into workspace (name, slug, status)
       values ($1, $2, 'active')
       on conflict (slug) do update set status = 'active'
       returning id`,
      ['InfluCon', INFLUCON_SLUG],
    );
    const workspaceId = workspace.rows[0]?.id;
    if (!workspaceId) throw new Error("InfluCon's workspace did not come back from the insert.");

    const password = generatePassword();
    const passwordHash = await argon2Hash(password, {
      algorithm: Algorithm.Argon2id,
      memoryCost: 65_536,
      timeCost: 3,
      parallelism: 1,
      outputLen: 32,
    });

    await client.query(
      `insert into app_user (workspace_id, email, name, role, password_hash)
       values ($1, $2, $3, 'influcon_admin'::user_role, $4)`,
      [workspaceId, email, name, passwordHash],
    );

    await client.query('commit');

    // Once, to a terminal. Not to a log aggregator, not to a file.
    console.log('\n  InfluCon operator created.\n');
    console.log(`    Sign in at the console with`);
    console.log(`    email     ${email}`);
    console.log(`    password  ${password}\n`);
    console.log('  This password is shown once and is not recoverable.');
    console.log('  Change it after signing in.\n');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error('Could not create the operator:', error instanceof Error ? error.message : error);
  process.exit(1);
});
