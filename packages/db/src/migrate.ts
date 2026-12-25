import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import pg from 'pg';

/**
 * Migration runner.
 *
 * Properties that matter in a deployment with more than one instance:
 *
 *  - A session-level advisory lock means exactly one process migrates at a
 *    time. The others wait, then find nothing to do.
 *  - Each file runs inside its own transaction. A failure rolls that file
 *    back whole; it never leaves a half-applied schema.
 *  - Applied files are recorded with a checksum. Editing a migration that has
 *    already run is a hard error, not a silent divergence between
 *    environments.
 *  - It connects with DATABASE_MIGRATION_URL, a privileged role. The
 *    application's own role has no DDL rights at all.
 */

const MIGRATION_LOCK_KEY = 8_273_401_662_091_117n;

/** `dist/migrate.js` sits one level below the package root, beside `migrations/`. */
const migrationsDir = join(__dirname, '..', 'migrations');

interface MigrationFile {
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

async function loadMigrations(): Promise<MigrationFile[]> {
  const entries = await readdir(migrationsDir);
  const files = entries.filter((name) => name.endsWith('.sql')).sort();

  return Promise.all(
    files.map(async (name) => {
      const sql = await readFile(join(migrationsDir, name), 'utf8');
      return {
        name,
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    }),
  );
}

async function ensureLedger(client: pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      name        text PRIMARY KEY,
      checksum    text NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now(),
      duration_ms integer NOT NULL
    )
  `);
}

export async function migrate(connectionString: string): Promise<void> {
  const pool = new pg.Pool({ connectionString, max: 1, application_name: 'influcon-migrator' });
  const client = await pool.connect();

  try {
    // Block concurrent migrators. Session-scoped, released in `finally`.
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY.toString()]);
    await ensureLedger(client);

    const { rows: applied } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migration',
    );
    const appliedByName = new Map(applied.map((row) => [row.name, row.checksum]));

    const migrations = await loadMigrations();
    let ran = 0;

    for (const migration of migrations) {
      const previousChecksum = appliedByName.get(migration.name);

      if (previousChecksum !== undefined) {
        if (previousChecksum !== migration.checksum) {
          throw new Error(
            `Migration ${migration.name} has changed since it was applied. ` +
              'Applied migrations are immutable — add a new migration instead.',
          );
        }
        continue;
      }

      const startedAt = Date.now();
      process.stdout.write(`  applying ${migration.name} ... `);

      try {
        await client.query('BEGIN');
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migration (name, checksum, duration_ms) VALUES ($1, $2, $3)',
          [migration.name, migration.checksum, Date.now() - startedAt],
        );
        await client.query('COMMIT');
        process.stdout.write(`ok (${Date.now() - startedAt}ms)\n`);
        ran += 1;
      } catch (error) {
        await client.query('ROLLBACK');
        process.stdout.write('failed\n');
        throw new Error(
          `Migration ${migration.name} failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }

    console.log(
      ran === 0
        ? `Schema is up to date (${migrations.length} migrations applied previously).`
        : `Applied ${ran} migration(s).`,
    );
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY.toString()]);
    client.release();
    await pool.end();
  }
}

// --- CLI entry point --------------------------------------------------------
// Runs only when invoked directly, so importing `migrate` from a test or a
// deployment script does not kick off a migration as a side effect.
if (require.main === module) {
  const connectionString = process.env['DATABASE_MIGRATION_URL'] ?? process.env['DATABASE_URL'];

  if (!connectionString) {
    console.error('DATABASE_MIGRATION_URL (or DATABASE_URL) must be set.');
    process.exit(1);
  }

  migrate(connectionString).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
