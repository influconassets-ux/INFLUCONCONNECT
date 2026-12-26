import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { envSchema } from './env.schema.ts';

/**
 * The boolean settings, and what happens when nobody sets them.
 *
 * These exist because of a real near-miss. Moving from zod 3 to zod 4 changed
 * what `.default()` means: in 3 the default was fed through the schema as
 * input, in 4 it is the already-parsed output. `booleanish` is an enum of
 * `'true' | 'false' | '1' | '0'` transformed into a boolean, so a string
 * default stopped compiling and had to become `.prefault()`.
 *
 * TypeScript caught the four call sites, but only because the types happened
 * to disagree. Had the default been written as a boolean to satisfy the new
 * signature, it would have compiled, and `SESSION_COOKIE_SECURE` could have
 * quietly defaulted to `false` — session cookies sent over plain HTTP in
 * production, with nothing failing to say so.
 *
 * So the defaults are pinned here rather than left to the compiler. A default
 * that decides whether a cookie is secure deserves a test that names it.
 */

/** The smallest environment the schema accepts, so each case varies one thing. */
const MINIMAL = {
  CORS_ALLOWED_ORIGINS: 'https://app.example.com',
  API_PUBLIC_URL: 'https://api.example.com',
  DASHBOARD_PUBLIC_URL: 'https://app.example.com',
  DATABASE_URL: 'postgresql://influcon_app:pw@localhost:5432/influcon',
  REDIS_URL: 'redis://localhost:6379',
  ENCRYPTION_KEY_ACTIVE_ID: 'k1',
  ENCRYPTION_KEY_K1: Buffer.alloc(32, 7).toString('base64'),
  HASH_PEPPER: Buffer.alloc(32, 9).toString('base64'),
} as const;

function parse(overrides: Record<string, string> = {}) {
  const result = envSchema.safeParse({ ...MINIMAL, ...overrides });
  assert.equal(
    result.success,
    true,
    result.success
      ? ''
      : `expected a valid environment, got: ${result.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
  );
  return result.success ? result.data : null;
}

describe('environment booleans', () => {
  it('keeps session cookies secure when nobody says otherwise', () => {
    assert.equal(parse()?.SESSION_COOKIE_SECURE, true);
  });

  it('leaves database and redis TLS off by default, as local development needs', () => {
    const env = parse();
    assert.equal(env?.DATABASE_SSL, false);
    assert.equal(env?.REDIS_TLS, false);
  });

  it('leaves S3 path-style addressing off by default', () => {
    assert.equal(parse()?.S3_FORCE_PATH_STYLE, false);
  });

  it('reads every spelling a container or .env file might supply', () => {
    assert.equal(parse({ DATABASE_SSL: 'true' })?.DATABASE_SSL, true);
    assert.equal(parse({ DATABASE_SSL: '1' })?.DATABASE_SSL, true);
    assert.equal(parse({ DATABASE_SSL: 'false' })?.DATABASE_SSL, false);
    assert.equal(parse({ DATABASE_SSL: '0' })?.DATABASE_SSL, false);
  });

  it('refuses a boolean it does not understand rather than guessing', () => {
    // 'yes' and 'TRUE' are the tempting near-misses. Falling back to false on
    // SESSION_COOKIE_SECURE would be the dangerous reading of either.
    for (const value of ['yes', 'TRUE', 'on', '']) {
      const result = envSchema.safeParse({ ...MINIMAL, SESSION_COOKIE_SECURE: value });
      assert.equal(result.success, false, `expected ${JSON.stringify(value)} to be rejected`);
    }
  });
});
