import { describe } from 'node:test';

import pg from 'pg';

/**
 * Is there actually a database to test against?
 *
 * Every test file in this package is an integration test: it asserts what
 * Postgres itself enforces — row-level security, check constraints, partial
 * unique indexes, enum values — none of which can be tested without
 * Postgres. Each one used to guard itself with
 *
 *     const describeIfDb = process.env['DATABASE_URL'] ? describe : describe.skip;
 *
 * which asks the wrong question. `DATABASE_URL` is set in `.env` on every
 * developer machine, pointing at `localhost:5432`, whether or not anything
 * is listening there. So on a machine with no local Postgres running, `pnpm
 * test` did not skip these: it ran all sixty of them and failed every one
 * with the same `ECONNREFUSED`, which under a recursive run also stopped
 * `pnpm -r test` before it reached the API and worker suites.
 *
 * Sixty identical failures is not a signal, and a signal that fires when
 * nothing is wrong teaches people to ignore the suite. So ask the real
 * question — can we open a connection — and when the answer is no, skip
 * with the reason attached, which `node:test` reports next to the suite.
 *
 * What this deliberately does NOT do is hide a real problem. A server that
 * answers and rejects the password is reported as exactly that, in the skip
 * reason, rather than being rounded off to "no database".
 */

/** Why the integration tests cannot run, or nothing if they can. */
export type DatabaseCheck =
  { readonly ok: true } | { readonly ok: false; readonly because: string };

/** How long to wait for a connection before calling the database absent. */
const PROBE_TIMEOUT_MS = 3_000;

export async function checkDatabase(): Promise<DatabaseCheck> {
  // The migration role is probed in preference to the app role: it is the
  // one with rights to create the fixtures, so it is the one whose absence
  // actually stops the tests.
  const url = process.env['DATABASE_MIGRATION_URL'] ?? process.env['DATABASE_URL'];
  if (!url || url.trim() === '') {
    return { ok: false, because: 'DATABASE_URL is not set' };
  }

  const pool = new pg.Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: PROBE_TIMEOUT_MS,
  });

  try {
    const client = await pool.connect();
    client.release();
    return { ok: true };
  } catch (error) {
    return { ok: false, because: reasonFor(error, url) };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/**
 * A suite that runs when there is a database, and says why when there is not.
 *
 * Returns a stand-in for `describe`, so a test file changes by one line:
 *
 *     const describeIfDb = await databaseSuite();
 */
export async function databaseSuite(): Promise<(name: string, fn: () => void) => void> {
  const check = await checkDatabase();

  if (check.ok) {
    return (name, fn) => {
      void describe(name, fn);
    };
  }

  const because = `${check.because} — run \`pnpm infra:up && pnpm db:migrate\``;
  return (name, fn) => {
    void describe(name, { skip: because }, fn);
  };
}

/**
 * The reason, in the words a person reading a skipped suite needs.
 *
 * `pg` reports a refused connection as an `AggregateError` holding one error
 * per resolved address — IPv6 and IPv4 for `localhost` — so the useful code
 * is on the aggregate rather than on any one of them.
 */
function reasonFor(error: unknown, url: string): string {
  const where = hostOf(url);
  const code = codeOf(error);

  switch (code) {
    case 'ECONNREFUSED':
      return `nothing is listening on ${where}`;
    case 'ETIMEDOUT':
      return `${where} did not answer within ${String(PROBE_TIMEOUT_MS)}ms`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `${where} could not be found`;
    case '28P01':
      return `${where} rejected the password — the database is there, the credentials are wrong`;
    case '3D000':
      return `${where} has no such database — run \`pnpm db:migrate\``;
    default:
      return error instanceof Error
        ? `${where}: ${error.message}`
        : `${where} could not be reached`;
  }
}

function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** `host:port` from a connection URL, without leaking the password. */
function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.port === '' ? parsed.hostname : `${parsed.hostname}:${parsed.port}`;
  } catch {
    return 'the database';
  }
}
