# Deploying InfluCon Connect

Four providers, six pieces:

| Piece                 | Runs on             | Why there                                                   |
| --------------------- | ------------------- | ----------------------------------------------------------- |
| Postgres              | Neon                | Needs `pgvector`, `citext`, `btree_gist`, `pg_trgm`          |
| Redis                 | Upstash             | BullMQ's job queues                                          |
| API (NestJS)          | Fly.io, region `bom`| Long-running, answers Telegram's webhook                     |
| Worker (BullMQ)       | Fly.io, region `bom`| Long-running, serves no port                                 |
| Dashboard (Next)      | Vercel              | What a salon owner uses                                      |
| Console (Next)        | Vercel              | What InfluCon's own staff use                                |

Mumbai (`bom`) for the two Fly apps because the customers are in India and the
database should be a short hop away, not an ocean away.

## The one thing that is easy to get wrong

The session cookie is `SameSite=Lax`. A browser sends a Lax cookie only back
to the site that set it, so a dashboard on `*.vercel.app` calling an API on
`*.fly.dev` would sign in successfully and then be signed out by the very next
request — two different sites, no cookie.

So the browser never talks to the API directly. Both Next apps carry a route
at `src/app/api/[...path]/route.ts` that proxies to it, which makes every call
same-site and leaves the cookie setting alone. That route is written by hand
rather than as a `rewrites()` entry for a second reason: a rewrite buffers the
response, and the inbox's event stream has to arrive as it happens, not when a
buffer decides to flush.

Two variables follow from this, and they are not the same thing:

- `NEXT_PUBLIC_API_BASE=/api` — where the browser sends its calls. A path.
- `NEXT_PUBLIC_API_URL=https://influcon-api.fly.dev` — the API's real public
  origin. Only the website-widget snippet uses it, because that snippet runs
  on the customer's own website, where a path of ours means nothing.
- `API_ORIGIN=https://influcon-api.fly.dev` — server-side only, used by the
  proxy route. Not `NEXT_PUBLIC_`: the browser has no business knowing it.

## 1. Postgres on Neon

Create a project in region `ap-south-1` (Mumbai), then in the SQL editor:

```sql
-- The application connects as a role that cannot bypass RLS. This is the
-- whole basis of tenant isolation: NOBYPASSRLS is not a precaution here,
-- it is the mechanism.
CREATE ROLE influcon_app LOGIN PASSWORD 'generate-a-long-one' NOBYPASSRLS;
CREATE ROLE influcon_migrator LOGIN PASSWORD 'a-different-long-one';
GRANT ALL ON SCHEMA public TO influcon_migrator;
GRANT USAGE ON SCHEMA public TO influcon_app;
```

Extensions are created by migration `0001_foundation.sql`; Neon permits all
four. Use the **pooled** connection string for `DATABASE_URL` and the direct
one for `DATABASE_MIGRATION_URL`, and append `?sslmode=require` to both.

Neon's free tier sleeps after five minutes idle and takes about a second to
wake. The first Telegram message after a quiet spell will be slower than the
rest. That is the free tier working as sold, not a fault.

## 2. Redis on Upstash

Create a database in the region nearest Mumbai. Take the `rediss://` URL — the
TLS one. `REDIS_TLS=true` is already set in the Fly config.

The worker's `QUEUE_DRAIN_DELAY_SECONDS=120` and
`QUEUE_STALLED_INTERVAL_SECONDS=300` exist because of this provider: Upstash
meters commands, and BullMQ at its defaults spends the entire monthly free
allowance on idle polling. See the comments in `infra/fly/worker.fly.toml`.

## 3. Secrets

Generate the two 32-byte keys. Losing `ENCRYPTION_KEY_K1` means losing every
stored Telegram bot token; losing `HASH_PEPPER` means invalidating every
session and every blind index.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # twice
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"      # TELEGRAM_WEBHOOK_SECRET
```

## 4. The API and worker on Fly

```bash
fly launch --no-deploy --copy-config --config infra/fly/api.fly.toml
fly launch --no-deploy --copy-config --config infra/fly/worker.fly.toml
```

Set the secrets on **both** apps (the worker needs the database, Redis, the
encryption keys and the model key; it does not need the session or CORS
settings):

```bash
fly secrets set --app influcon-api \
  DATABASE_URL='postgresql://influcon_app:...@...neon.tech/influcon?sslmode=require' \
  DATABASE_MIGRATION_URL='postgresql://influcon_migrator:...?sslmode=require' \
  REDIS_URL='rediss://default:...@...upstash.io:6379' \
  ENCRYPTION_KEY_ACTIVE_ID='k1' \
  ENCRYPTION_KEY_K1='...' \
  HASH_PEPPER='...' \
  TELEGRAM_WEBHOOK_SECRET='...' \
  GOOGLE_AI_API_KEY='...' \
  SENTRY_DSN='https://...ingest.sentry.io/...' \
  API_PUBLIC_URL='https://influcon-api.fly.dev' \
  DASHBOARD_PUBLIC_URL='https://influcon-dashboard.vercel.app' \
  CONSOLE_PUBLIC_URL='https://influcon-console.vercel.app' \
  CORS_ALLOWED_ORIGINS='https://influcon-dashboard.vercel.app,https://influcon-console.vercel.app'
```

`SENTRY_DSN` is required in production and deliberately so — nobody watches a
log file at eleven at night. A free Sentry project takes two minutes.

`META_*` and `RAZORPAY_*` are **not** required, because `WHATSAPP_ENABLED` and
`BILLING_ENABLED` both default to false. Switch either on and its secrets
become mandatory again. Do not invent placeholder values to get past a check:
a made-up app secret fails every signature test silently while reading, to the
next person, as configured.

```bash
fly deploy --config infra/fly/api.fly.toml      # runs the migrations first
fly deploy --config infra/fly/worker.fly.toml
```

## 5. The two Next apps on Vercel

One Vercel project per app, both pointed at this repository.

| Setting          | Dashboard                   | Console                   |
| ---------------- | --------------------------- | ------------------------- |
| Root directory   | `frontend/dashboard`        | `frontend/console`        |
| Framework        | Next.js                     | Next.js                   |
| Install command  | `pnpm install --frozen-lockfile` | same                 |

Environment variables on each:

```
API_ORIGIN=https://influcon-api.fly.dev
NEXT_PUBLIC_API_BASE=/api
NEXT_PUBLIC_API_URL=https://influcon-api.fly.dev
```

Vercel needs to see the whole workspace to resolve `@influcon/web`, so set the
root directory as above and leave "Include files outside root directory" on.

`output: 'standalone'` in both `next.config.mjs` is for self-hosting and is
ignored by Vercel. It is left in so the apps can still be containerised.

## 6. Point Telegram at the new API

The webhook URL in the database still names whatever tunnel was used for
testing. For each connected bot, re-register:

```
https://influcon-api.fly.dev/webhooks/telegram/<channel-id>
```

Until this is done, messages go to an address that no longer answers, and the
Channels screen will say the channel is working because nothing has failed —
nothing has been tried.

## What is still single-tenant and should not be

`TELEGRAM_WEBHOOK_SECRET` is one value for the whole platform. Every
customer's bot callback is authenticated with the same secret, so a customer
who learns it can post as any other customer's bot. This is acceptable while
InfluCon runs every bot itself and unacceptable the moment a client supplies
their own. A per-channel secret belongs in the channel record, beside the
token.
