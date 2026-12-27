# Deploying InfluCon Connect

Four providers, five pieces:

| Piece                 | Runs on             | Why there                                                   |
| --------------------- | ------------------- | ----------------------------------------------------------- |
| Postgres              | Neon                | Needs `pgvector`, `citext`, `btree_gist`, `pg_trgm`          |
| Redis                 | Upstash             | BullMQ's job queues                                          |
| API + workers         | Render, `singapore` | One process — see "Why one service" below            |
| Dashboard (Next)      | Vercel              | What a salon owner uses                                      |
| Console (Next)        | Vercel              | What InfluCon's own staff use                                |

Render has no India region, so Singapore is the nearest. Neon is in Mumbai;
the hop between them is the price of the free tier.

## Why one service, not two

Render has no free background worker — free compute is web services, static
sites and databases only — and free instance hours are a pool of **750 per
workspace per month**, not per service. One service awake around the clock
spends about 730 of them, so a second would exhaust the pool mid-month and
Render would suspend both until the month turned over.

So `RUN_WORKERS_IN_PROCESS=true`: the API hosts the job workers itself. The
cost is real and is written down in `backend/api/src/main.ts` — a slow model
call now competes with staff loading their inbox, and a crash takes both
halves down together. Split them again as soon as there is $7 a month for a
background worker.

Two more things Render's free tier will do to you:

- **It spins down after 15 minutes without traffic**, and the wake takes about
  a minute. A Telegram webhook arriving at a sleeping service is a message
  your customer does not get an answer to. Keep it awake with an external
  pinger (cron-job.org, UptimeRobot) hitting `/health` every 10 minutes —
  Render's own cron jobs are not free either.
- **Render may restart a free instance at any time.** That is why
  `QUEUE_STALLED_INTERVAL_SECONDS` is 60 here and not 300: a job whose
  process vanished should be picked up again quickly, because here that is
  ordinary rather than rare.

0.1 CPU and 512 MB is what free buys. It will work and it will not be quick.

## The one thing that is easy to get wrong

The session cookie is `SameSite=Lax`. A browser sends a Lax cookie only back
to the site that set it, so a dashboard on `*.vercel.app` calling an API on
`*.onrender.com` would sign in successfully and then be signed out by the very next
request — two different sites, no cookie.

So the browser never talks to the API directly. Both Next apps carry a route
at `src/app/api/[...path]/route.ts` that proxies to it, which makes every call
same-site and leaves the cookie setting alone. That route is written by hand
rather than as a `rewrites()` entry for a second reason: a rewrite buffers the
response, and the inbox's event stream has to arrive as it happens, not when a
buffer decides to flush.

Two variables follow from this, and they are not the same thing:

- `NEXT_PUBLIC_API_BASE=/api` — where the browser sends its calls. A path.
- `NEXT_PUBLIC_API_URL=https://influcon-api.onrender.com` — the API's real public
  origin. Only the website-widget snippet uses it, because that snippet runs
  on the customer's own website, where a path of ours means nothing.
- `API_ORIGIN=https://influcon-api.onrender.com` — server-side only, used by the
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
TLS one. `REDIS_TLS=true` is already set in `render.yaml`.

The worker's `QUEUE_DRAIN_DELAY_SECONDS=120` and
`QUEUE_STALLED_INTERVAL_SECONDS=300` exist because of this provider: Upstash
meters commands, and BullMQ at its defaults spends the entire monthly free
allowance on idle polling. See the comments in `render.yaml`.

## 3. Secrets

Generate the two 32-byte keys. Losing `ENCRYPTION_KEY_K1` means losing every
stored Telegram bot token; losing `HASH_PEPPER` means invalidating every
session and every blind index.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # twice
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"      # TELEGRAM_WEBHOOK_SECRET
```

## 4. The API on Render

Render reads `render.yaml` at the repository root. **New > Blueprint**, pick
this repository, and it creates the service with everything in that file
already set. The variables marked `sync: false` are the ones it will ask you
for — they are the secrets, and they stay out of git.

Supply these in the dashboard:

```
DATABASE_URL            postgresql://influcon_app:...@...neon.tech/influcon?sslmode=require
DATABASE_MIGRATION_URL  postgresql://influcon_migrator:...?sslmode=require
REDIS_URL               rediss://default:...@...upstash.io:6379
ENCRYPTION_KEY_ACTIVE_ID  k1
ENCRYPTION_KEY_K1       <32-byte base64>
HASH_PEPPER             <32-byte base64>
TELEGRAM_WEBHOOK_SECRET <64 hex chars>
GOOGLE_AI_API_KEY       <your key>
SENTRY_DSN              https://...ingest.sentry.io/...
API_PUBLIC_URL          https://influcon-api.onrender.com
DASHBOARD_PUBLIC_URL    https://influcon-dashboard.vercel.app
CONSOLE_PUBLIC_URL      https://influcon-console.vercel.app
CORS_ALLOWED_ORIGINS    https://influcon-dashboard.vercel.app,https://influcon-console.vercel.app
```

`SENTRY_DSN` is required in production and deliberately so — nobody watches a
log file at eleven at night. A free Sentry project takes two minutes.

`META_*` and `RAZORPAY_*` are **not** required, because `WHATSAPP_ENABLED` and
`BILLING_ENABLED` both default to false. Switch either on and its secrets
become mandatory again. Do not invent placeholder values to get past a check:
a made-up app secret fails every signature test silently while reading, to the
next person, as configured.

The first build takes ten to fifteen minutes. 0.1 CPU compiles slowly.

### Keep it awake

A free service sleeps after 15 minutes without traffic and takes about a
minute to wake. Telegram will not wait. Set up a free external pinger —
[cron-job.org](https://cron-job.org) or [UptimeRobot](https://uptimerobot.com)
— on:

```
GET https://influcon-api.onrender.com/health   every 10 minutes
```

Ten minutes, not fourteen: the clock is Render's, not yours, and a ping that
lands a minute late lands after the service has already gone down.

Watch the hours. Awake around the clock spends ~730 of the 750 free instance
hours in the month. That is the whole budget for the workspace, so do not add
a second free service and expect either to survive to the 30th.

## 4b. Create the first InfluCon operator

The database is empty, so there is nobody to sign in as — and the console is
where customers get onboarded. `seed-dev` cannot help here: it writes a known
password and refuses to run against anything but a local host.

From the Render shell (**Dashboard → your service → Shell**):

```bash
node --experimental-strip-types scripts/bootstrap-admin.mts ops@influcon.in "InfluCon Operations"
```

It prints a generated password once. Copy it before closing the shell —
nothing stores it and no route reads it back.

It refuses to run a second time. Further operators are added from inside the
console, where who added whom is recorded; a script run from a laptop records
nothing.

## 5. The two Next apps on Vercel

One Vercel project per app, both pointed at this repository.

| Setting          | Dashboard                   | Console                   |
| ---------------- | --------------------------- | ------------------------- |
| Root directory   | `frontend/dashboard`        | `frontend/console`        |
| Framework        | Next.js                     | Next.js                   |
| Install command  | `pnpm install --frozen-lockfile` | same                 |

Environment variables on each:

```
API_ORIGIN=https://influcon-api.onrender.com
NEXT_PUBLIC_API_BASE=/api
NEXT_PUBLIC_API_URL=https://influcon-api.onrender.com
```

Vercel needs to see the whole workspace to resolve `@influcon/web`, so set the
root directory as above and leave "Include files outside root directory" on.

`output: 'standalone'` in both `next.config.mjs` is for self-hosting and is
ignored by Vercel. It is left in so the apps can still be containerised.

## 6. Point Telegram at the new API

The webhook URL in the database still names whatever tunnel was used for
testing. For each connected bot, re-register:

```
https://influcon-api.onrender.com/webhooks/telegram/<channel-id>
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

## Moving off the free tier

`infra/fly/` and `infra/docker/worker.Dockerfile` are kept for the day the
workers move back into their own process — which is the right shape and the
one this was built for. When there is a budget for a second always-on
process, set `RUN_WORKERS_IN_PROCESS=false`, deploy the worker image
alongside, and the API stops carrying it.
