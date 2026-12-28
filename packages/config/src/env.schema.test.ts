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

/**
 * What production insists on.
 *
 * These checks are the last thing standing between a half-configured
 * deployment and real customers, so the rule they encode is worth stating
 * plainly: a feature's secrets are required when that feature is switched
 * on, and the obligations that are not features are required always.
 *
 * The tests matter in both directions. A deployment that does not offer
 * WhatsApp must be able to start — demanding Meta's secrets from it only
 * teaches people to invent values, and an invented app secret is worse than
 * an absent one, because it fails every signature check silently while
 * reading as configured. Equally, switching the feature on must bring the
 * requirement back, or the gate is just a way around the gate.
 */

/** Everything production demands regardless of which features are on. */
const PRODUCTION = {
  ...MINIMAL,
  NODE_ENV: 'production',
  SESSION_COOKIE_SECURE: 'true',
  DATABASE_SSL: 'true',
  TELEGRAM_WEBHOOK_SECRET: 'x'.repeat(64),
  SENTRY_DSN: 'https://abc@o1.ingest.sentry.io/2',
} as const;

/** The fields a failed parse complained about. */
function failures(overrides: Record<string, string>): string[] {
  const result = envSchema.safeParse({ ...PRODUCTION, ...overrides });
  return result.success ? [] : result.error.issues.map((issue) => String(issue.path[0]));
}

describe('production requirements', () => {
  it('starts without WhatsApp or payments, because neither is switched on', () => {
    assert.deepEqual(failures({}), []);
  });

  it('demands Meta secrets once WhatsApp is switched on', () => {
    const missing = failures({ WHATSAPP_ENABLED: 'true' });
    assert.deepEqual(missing.sort(), ['META_APP_SECRET', 'META_WEBHOOK_VERIFY_TOKEN']);
  });

  it('accepts WhatsApp once its secrets are supplied', () => {
    assert.deepEqual(
      failures({
        WHATSAPP_ENABLED: 'true',
        META_APP_SECRET: 'm'.repeat(32),
        META_WEBHOOK_VERIFY_TOKEN: 'v'.repeat(32),
      }),
      [],
    );
  });

  it('demands Razorpay secrets once billing is switched on', () => {
    const missing = failures({ BILLING_ENABLED: 'true' });
    assert.deepEqual(missing.sort(), [
      'RAZORPAY_KEY_ID',
      'RAZORPAY_KEY_SECRET',
      'RAZORPAY_WEBHOOK_SECRET',
    ]);
  });

  it('always demands the Telegram webhook secret, which is not optional on a live host', () => {
    // Without it the API cannot tell a real Telegram callback from anybody
    // else's POST to the same URL.
    assert.deepEqual(failures({ TELEGRAM_WEBHOOK_SECRET: '' }), ['TELEGRAM_WEBHOOK_SECRET']);
  });

  it('always demands somewhere to report errors', () => {
    assert.deepEqual(failures({ SENTRY_DSN: '' }), ['SENTRY_DSN']);
  });

  it('still refuses plain-HTTP cookies, plain-text database links and http origins', () => {
    assert.deepEqual(failures({ SESSION_COOKIE_SECURE: 'false' }), ['SESSION_COOKIE_SECURE']);
    assert.deepEqual(failures({ DATABASE_SSL: 'false' }), ['DATABASE_SSL']);
    assert.deepEqual(failures({ CORS_ALLOWED_ORIGINS: 'http://app.example.com' }), [
      'CORS_ALLOWED_ORIGINS',
    ]);
  });

  it('asks nothing extra of development, which has no secrets to lose', () => {
    const result = envSchema.safeParse({ ...MINIMAL, NODE_ENV: 'development' });
    assert.equal(result.success, true);
  });
});

describe('whitespace around hand-pasted secrets', () => {
  // These exist because of a real deploy. Three variables were pasted into a
  // hosting dashboard with a trailing newline and the service refused to
  // start, reporting that the keys were malformed — which read as "your keys
  // are wrong" rather than "your paste has a newline in it". The URL settings
  // beside them carried the same newline and passed silently, because the
  // WHATWG URL parser trims, so nothing in the report hinted at the real
  // cause.

  it('accepts a key with a trailing newline, as a paste usually has', () => {
    assert.deepEqual(failures({ ENCRYPTION_KEY_K1: `${PRODUCTION.ENCRYPTION_KEY_K1}\n` }), []);
  });

  it('accepts surrounding spaces on a key', () => {
    assert.deepEqual(failures({ HASH_PEPPER: `  ${PRODUCTION.HASH_PEPPER}  ` }), []);
  });

  it('accepts a padded active key id', () => {
    assert.deepEqual(failures({ ENCRYPTION_KEY_ACTIVE_ID: ' k1\n' }), []);
  });

  it('still refuses a key that is genuinely too short', () => {
    // Deduplicated: a short key trips both the shape check and the decoded
    // length check, so the same variable is named twice. That is the right
    // behaviour — both statements are true and an operator benefits from
    // reading them — it is only this assertion that cares about the field.
    const named = new Set(failures({ ENCRYPTION_KEY_K1: 'dG9vIHNob3J0' }));
    assert.deepEqual([...named], ['ENCRYPTION_KEY_K1']);
  });

  it('still refuses whitespace inside a key, which is corruption not formatting', () => {
    const split = `${PRODUCTION.ENCRYPTION_KEY_K1.slice(0, 20)} ${PRODUCTION.ENCRYPTION_KEY_K1.slice(20)}`;
    assert.deepEqual(failures({ ENCRYPTION_KEY_K1: split }), ['ENCRYPTION_KEY_K1']);
  });

  it('still refuses a quoted key, because the quotes are part of the value', () => {
    assert.deepEqual(failures({ HASH_PEPPER: `"${PRODUCTION.HASH_PEPPER}"` }), ['HASH_PEPPER']);
  });

  it('still refuses an uppercase active key id', () => {
    assert.deepEqual(failures({ ENCRYPTION_KEY_ACTIVE_ID: 'K1' }), ['ENCRYPTION_KEY_ACTIVE_ID']);
  });
});

/**
 * Telegram's setWebhook accepts only `A-Z a-z 0-9 _ -` in secret_token.
 * A base64 secret passes every check we used to make, boots healthy, and
 * then fails at connect time with "Bad Request: secret token contains
 * illegal characters" — a message that names neither the variable nor the
 * host it came from.
 */
describe('TELEGRAM_WEBHOOK_SECRET uses Telegram alphabet', () => {
  const ok = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';

  it('accepts a base64url secret', () => {
    assert.deepEqual([...failures({ TELEGRAM_WEBHOOK_SECRET: ok })], []);
  });

  it('accepts underscore and hyphen, which base64url produces', () => {
    assert.deepEqual([...failures({ TELEGRAM_WEBHOOK_SECRET: 'a_b-c_d-' + 'x'.repeat(24) })], []);
  });

  for (const [name, bad] of [
    ['plus', 'a+b' + 'x'.repeat(30)],
    ['slash', 'a/b' + 'x'.repeat(30)],
    ['base64 padding', 'x'.repeat(30) + '=='],
  ] as const) {
    it(`rejects ${name}, which Telegram refuses`, () => {
      assert.deepEqual(
        [...failures({ TELEGRAM_WEBHOOK_SECRET: bad })],
        ['TELEGRAM_WEBHOOK_SECRET'],
      );
    });
  }

  it('still rejects a secret that is too short', () => {
    assert.deepEqual(
      [...failures({ TELEGRAM_WEBHOOK_SECRET: 'short' })],
      ['TELEGRAM_WEBHOOK_SECRET'],
    );
  });

  it('trims a hand-pasted secret rather than failing on the newline', () => {
    assert.deepEqual([...failures({ TELEGRAM_WEBHOOK_SECRET: `  ${ok}\n` })], []);
  });
});

describe('AI_REQUESTS_PER_MINUTE', () => {
  it('defaults low enough for a free provider key', () => {
    assert.equal(envSchema.parse(PRODUCTION).AI_REQUESTS_PER_MINUTE, 10);
  });

  it('accepts a raised limit for a paid key', () => {
    const env = envSchema.parse({ ...PRODUCTION, AI_REQUESTS_PER_MINUTE: '600' });
    assert.equal(env.AI_REQUESTS_PER_MINUTE, 600);
  });

  it('refuses zero, which would stop the queue entirely', () => {
    assert.deepEqual([...failures({ AI_REQUESTS_PER_MINUTE: '0' })], ['AI_REQUESTS_PER_MINUTE']);
  });
});
