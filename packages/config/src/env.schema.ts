import { z } from 'zod';

/**
 * Environment contract for every InfluCon Connect service.
 *
 * Design rules this file enforces:
 *  1. The process refuses to start on a malformed or missing value. A service
 *     that boots with half a configuration is a service that fails in
 *     production at the worst moment.
 *  2. Production tightens the rules. Settings that are merely inconvenient in
 *     development (insecure cookies, disabled TLS, placeholder keys) are hard
 *     errors once NODE_ENV is `production`.
 *  3. No secret is ever printed. Validation errors name the offending variable
 *     and the reason, never the value.
 */

const BASE64_32_BYTES = /^[A-Za-z0-9+/]{42,}={0,2}$/;

/**
 * A 32-byte key, supplied base64-encoded. Rejects the template placeholders.
 *
 * `.trim()` first, and it earns its place: these values are pasted into a
 * hosting dashboard by hand, and a paste picks up a trailing newline about as
 * often as it does not. Whitespace around base64 is never meaningful, so
 * accepting it loses nothing — while rejecting it cost a real deploy, with an
 * error that pointed at the key rather than at the space after it.
 *
 * What made that failure slow to read was the company it kept: the URL
 * settings alongside these were pasted with the same trailing space and
 * passed, because the WHATWG URL parser trims. So the report named the three
 * strictest variables and said nothing about the dozen that shared the
 * defect, which reads as "those three values are wrong" rather than "your
 * paste has whitespace in it".
 */
const secretKey = (label: string) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required`)
    .refine((value) => !value.startsWith('REPLACE_ME'), {
      message: `${label} still holds the .env.example placeholder — generate a real key`,
    })
    .refine((value) => BASE64_32_BYTES.test(value), {
      message: `${label} must be at least 32 bytes of base64`,
    })
    .refine((value) => Buffer.from(value, 'base64').length >= 32, {
      message: `${label} must decode to at least 32 bytes`,
    });

const booleanish = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/**
 * An optional setting, where blank means absent.
 *
 * `.env` files and container orchestrators both supply unset variables as
 * empty strings rather than omitting them. Without this, `FOO=` reads as the
 * value `""` and fails a `min()` check that was only ever meant to apply to
 * a value someone actually set. Wrap every optional secret in this.
 */
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

const port = z.coerce.number().int().min(1).max(65_535);

const postgresUrl = (label: string) =>
  z
    .string()
    .url(`${label} must be a valid URL`)
    .refine((value) => value.startsWith('postgresql://') || value.startsWith('postgres://'), {
      message: `${label} must be a postgresql:// connection string`,
    });

/**
 * CORS origins are parsed from a comma-separated list into exact origins.
 * A wildcard is rejected outright: the API serves credentialed, cookie-bearing
 * requests, and `*` with credentials is both forbidden by the browser and a
 * standing invitation to cross-site attacks.
 */
const corsOrigins = z
  .string()
  .min(1, 'CORS_ALLOWED_ORIGINS is required')
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  )
  .refine((origins) => origins.length > 0, {
    message: 'CORS_ALLOWED_ORIGINS must list at least one origin',
  })
  .refine((origins) => !origins.includes('*'), {
    message: 'CORS_ALLOWED_ORIGINS must not contain "*" — list exact origins',
  })
  .refine(
    (origins) =>
      origins.every((origin) => {
        try {
          const url = new URL(origin);
          // An origin is scheme + host + port. A path means a misconfiguration.
          return url.origin === origin;
        } catch {
          return false;
        }
      }),
    { message: 'Every CORS origin must be a bare origin, e.g. https://app.example.com' },
  );

export const envSchema = z
  .object({
    // --- Runtime ------------------------------------------------------------
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    API_PORT: port.default(4000),
    CORS_ALLOWED_ORIGINS: corsOrigins,
    API_PUBLIC_URL: z.string().url(),
    DASHBOARD_PUBLIC_URL: z.string().url(),
    /** InfluCon's own console: a separate app on a separate origin. */
    CONSOLE_PUBLIC_URL: optional(z.string().url()),
    TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
    /**
     * Run the job workers inside the API process instead of their own.
     *
     * Off by default, and that default is the right one: the two are
     * separated so that a slow model call cannot consume the request threads
     * staff are waiting on, and so that a crash in one does not take the
     * other with it. Switch it on only where a host offers no second
     * always-on process and the choice is between this and no AI replies.
     */
    RUN_WORKERS_IN_PROCESS: booleanish.prefault('false'),

    // --- PostgreSQL ---------------------------------------------------------
    DATABASE_URL: postgresUrl('DATABASE_URL'),
    DATABASE_MIGRATION_URL: optional(postgresUrl('DATABASE_MIGRATION_URL')),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    DATABASE_SSL: booleanish.prefault('false'),

    // --- Redis --------------------------------------------------------------
    REDIS_URL: z.string().url(),
    REDIS_TLS: booleanish.prefault('false'),

    // --- Cryptography -------------------------------------------------------
    ENCRYPTION_KEY_ACTIVE_ID: z
      .string()
      // Trimmed for the same reason as secretKey above: hand-pasted, and a
      // stray newline says nothing about which key is active.
      .trim()
      .regex(/^[a-z0-9_]{1,16}$/, 'ENCRYPTION_KEY_ACTIVE_ID must be lowercase alphanumeric'),
    ENCRYPTION_KEY_K1: secretKey('ENCRYPTION_KEY_K1'),
    HASH_PEPPER: secretKey('HASH_PEPPER'),

    // --- Sessions -----------------------------------------------------------
    SESSION_COOKIE_NAME: z.string().min(1).default('ic_session'),
    SESSION_TTL_MINUTES: z.coerce.number().int().min(5).max(1_440).default(60),
    SESSION_ABSOLUTE_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
    SESSION_COOKIE_DOMAIN: optional(z.string()),
    SESSION_COOKIE_SECURE: booleanish.prefault('true'),

    // --- Meta ---------------------------------------------------------------
    /**
     * Whether WhatsApp and Instagram are switched on at all.
     *
     * Production used to demand Meta's secrets unconditionally, which meant a
     * deployment that does not offer WhatsApp could not start without
     * inventing values for it. Inventing them is worse than not having them:
     * a made-up app secret still fails every signature check, but it does so
     * silently, and the next person reads the variable as configured.
     *
     * The requirement now follows the feature. Switch the channel on and the
     * secrets are mandatory again.
     */
    WHATSAPP_ENABLED: booleanish.prefault('false'),
    META_APP_SECRET: optional(z.string().min(16)),
    META_WEBHOOK_VERIFY_TOKEN: optional(z.string().min(16)),
    META_GRAPH_API_VERSION: z
      .string()
      .regex(/^v\d+\.\d+$/)
      .default('v23.0'),

    // --- Website chat widget (CH-02) ----------------------------------------
    /**
     * How long a visitor's widget session lasts. Short by design: the token
     * is held in a browser on a site we do not control, so its blast radius
     * is bounded by time as well as by the origin allowlist.
     */
    WIDGET_SESSION_TTL_MINUTES: z.coerce.number().int().min(5).max(1_440).default(120),
    /** Messages one widget session may send per hour, before it is throttled. */
    WIDGET_MESSAGES_PER_HOUR: z.coerce.number().int().min(1).max(1_000).default(60),
    /** New sessions one address may open per hour. Blunt, and effective. */
    WIDGET_SESSIONS_PER_HOUR_PER_IP: z.coerce.number().int().min(1).max(500).default(20),

    // --- Telegram -----------------------------------------------------------
    TELEGRAM_BOT_TOKEN: optional(z.string().min(16)),
    /**
     * The shared secret Telegram echoes back on every webhook call.
     *
     * The character set is Telegram's, not ours: setWebhook accepts only
     * `A-Z a-z 0-9 _ -` in `secret_token`, so the obvious way to make a
     * secret — 32 random bytes as base64 — produces a value Telegram
     * rejects outright with "secret token contains illegal characters".
     *
     * Checked here rather than left to Telegram, because without this the
     * value is accepted at boot, the API starts healthy, and the failure
     * surfaces much later as a channel that will not connect, with the
     * real cause named in a provider's error string and nowhere else.
     *
     * `base64url` is the easy correct answer:
     *   node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"
     */
    TELEGRAM_WEBHOOK_SECRET: optional(
      z
        .string()
        .trim()
        .min(32)
        .max(256)
        .regex(
          /^[A-Za-z0-9_-]+$/,
          'TELEGRAM_WEBHOOK_SECRET may use only letters, digits, underscore and hyphen — Telegram rejects anything else. Generate one with base64url, not base64.',
        ),
    ),

    // --- Razorpay -----------------------------------------------------------
    /** Whether the product takes money yet. Same reasoning as WHATSAPP_ENABLED. */
    BILLING_ENABLED: booleanish.prefault('false'),
    RAZORPAY_KEY_ID: optional(z.string()),
    RAZORPAY_KEY_SECRET: optional(z.string()),
    RAZORPAY_WEBHOOK_SECRET: optional(z.string().min(16)),

    // --- AI providers -------------------------------------------------------
    GOOGLE_AI_API_KEY: optional(z.string()),
    ANTHROPIC_API_KEY: optional(z.string()),
    SARVAM_API_KEY: optional(z.string()),
    AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
    /**
     * How many model requests a minute each AI queue may make.
     *
     * The provider's limit, not ours, which is why it is configuration
     * rather than a constant. Gemini's free tier counts per minute and
     * refuses the rest with 429. The worker then fails over to the backup
     * model — same provider, same quota — and finally to answering from
     * source text, or to nothing at all when retrieval scored too low to
     * quote. So the symptom is empty and quoted replies, not an error
     * anybody sees, and it looks exactly like a retrieval problem.
     *
     * Both AI-calling queues take this value and share one provider key,
     * so the real ceiling with a test running during live traffic is
     * twice this. Halve it if both can happen at once.
     */
    AI_REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(10),

    // --- Object storage -----------------------------------------------------
    S3_ENDPOINT: optional(z.string().url()),
    S3_REGION: z.string().default('ap-south-1'),
    S3_BUCKET: optional(z.string()),
    S3_ACCESS_KEY_ID: optional(z.string()),
    S3_SECRET_ACCESS_KEY: optional(z.string()),
    S3_FORCE_PATH_STYLE: booleanish.prefault('false'),

    // --- Observability ------------------------------------------------------
    SENTRY_DSN: optional(z.string().url()),
    OTEL_EXPORTER_OTLP_ENDPOINT: optional(z.string().url()),
    OTEL_SERVICE_NAME: z.string().default('influcon-api'),
  })
  // --- Production hardening -------------------------------------------------
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;

    const require = (field: keyof typeof env, reason: string) => {
      if (!env[field]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${String(field)} is required in production: ${reason}`,
        });
      }
    };

    if (!env.SESSION_COOKIE_SECURE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SESSION_COOKIE_SECURE'],
        message: 'Session cookies must be Secure in production',
      });
    }

    if (!env.DATABASE_SSL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_SSL'],
        message: 'Database connections must use TLS in production',
      });
    }

    for (const origin of env.CORS_ALLOWED_ORIGINS) {
      if (!origin.startsWith('https://')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ALLOWED_ORIGINS'],
          message: `Production origins must use https, got "${origin}"`,
        });
      }
    }

    // A feature's secrets are required when the feature is on, and not
    // before. A deployment that does not offer WhatsApp or take payments is
    // a legitimate deployment, not a misconfigured one.
    if (env.WHATSAPP_ENABLED) {
      require('META_APP_SECRET', 'webhook signatures cannot be verified without it');
      require('META_WEBHOOK_VERIFY_TOKEN', 'Meta webhook registration requires it');
    }

    if (env.BILLING_ENABLED) {
      require('RAZORPAY_KEY_ID', 'payments cannot be taken without it');
      require('RAZORPAY_KEY_SECRET', 'payments cannot be taken without it');
      require('RAZORPAY_WEBHOOK_SECRET', 'payment notices must be signature-checked');
    }

    // Telegram is different: a bot token lives per workspace in the database,
    // so the platform-wide pair is only the shared webhook secret. Without it
    // the API cannot tell a real Telegram callback from anyone else's POST.
    require('TELEGRAM_WEBHOOK_SECRET', 'inbound Telegram callbacks cannot be authenticated');

    // Not a feature, an obligation: nobody watches a log file at 11pm.
    require('SENTRY_DSN', 'production errors must be reported');
  });

export type Env = z.infer<typeof envSchema>;
