# Deploying InfluCon Connect

Four providers, five pieces:

| Piece                 | Runs on             | Why there                                                   |
| --------------------- | ------------------- | ----------------------------------------------------------- |
| Postgres              | Neon                | Needs `pgvector`, `citext`, `btree_gist`, `pg_trgm`          |
| Redis                 | Upstash             | BullMQ's job queues                                          |
| API + workers         | Render, `singapore` | One process — see "Why one service" below            |
| Dashboard (Next)      | Netlify              | What a salon owner uses                                      |
| Console (Next)        | Netlify              | What InfluCon's own staff use                                |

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
to the site that set it, so a dashboard on `*.netlify.app` calling an API on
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

Order matters here, and the reason is a chicken-and-egg: the migrations create
the application role, but create it with no password, and the API will not
start without one. So the migrations are run by hand once, before the first
deploy.

**a. Create the project.** Region **AWS Asia Pacific 1 (Mumbai)** —
`ap-south-1`. Neon gives you an owner role, usually `neondb_owner`, and that
is the privileged one. It is not a real superuser; no managed Postgres gives
you one of those.

**b. Install the extensions**, in Neon's SQL Editor, as that owner role. The
migration asks for them too, but asking is not enough: `pgvector` is not a
trusted extension, so only the privileged role can install it.

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

**c. Run the migrations once, from a machine with this repository**, using the
**direct** connection string — not the pooled one. The runner takes a
session-level advisory lock so that only one process migrates at a time, and
a session-level lock does not survive a transaction pooler.

```bash
DATABASE_MIGRATION_URL='postgresql://neondb_owner:...@ep-xxx.ap-south-1.aws.neon.tech/neondb?sslmode=require' \
  pnpm --filter @influcon/db migrate
```

This creates `influcon_app` and `influcon_migrator`, every table, and the
row-level security policies.

**d. Give the application role a login**, back in the SQL Editor. The
migration deliberately creates it `NOLOGIN`: a role that can sign in is a
credential, and a credential belongs to whoever is deploying, not to a file
in git.

```sql
ALTER ROLE influcon_app LOGIN PASSWORD 'a-long-random-password';
GRANT CONNECT ON DATABASE neondb TO influcon_app;
```

**e. Check the thing that actually matters.**

```sql
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'influcon_app';
```

Both flags must be `false`. If either is `true`, every tenancy policy in this
database is decorative and one salon could read another's conversations. The
API and worker check this at startup and refuse to run, so a mistake here
shows up as a service that will not boot rather than as a leak — but check it
anyway.

**Do not create `influcon_app` through the Neon console UI.** Roles created
that way are granted `neon_superuser`, which carries `BYPASSRLS`. Create it
by running the migration, as above.

**f. The two URLs for Render:**

| Variable                 | Which Neon string | Why                                        |
| ------------------------ | ----------------- | ------------------------------------------ |
| `DATABASE_URL`           | **Pooled**, as `influcon_app` | Many short-lived connections   |
| `DATABASE_MIGRATION_URL` | **Direct**, as `neondb_owner`  | Session-level advisory lock    |

Append `?sslmode=require` to both.

Neon's free tier sleeps after five minutes idle and takes about a second to
wake. The first Telegram message after a quiet spell is slower than the rest.
That is the free tier working as sold, not a fault.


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
DASHBOARD_PUBLIC_URL    https://influcon-dashboard.netlify.app
CONSOLE_PUBLIC_URL      https://influcon-console.netlify.app
CORS_ALLOWED_ORIGINS    https://influcon-dashboard.netlify.app,https://influcon-console.netlify.app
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

## 5. The two Next apps on Netlify

One Netlify site per app, both from this repository.

| Setting            | Dashboard                        | Console                        |
| ------------------ | -------------------------------- | ------------------------------ |
| Base directory     | `frontend/dashboard`             | `frontend/console`             |
| Build command      | from `netlify.toml`              | from `netlify.toml`            |
| Publish directory  | `.next`                          | `.next`                        |

Each app has its own `netlify.toml` holding the build command and Node
version, so the only thing to set in the UI is the base directory. Netlify
installs from the workspace root above it, which is what pnpm needs — the
lockfile is there and each app depends on local packages.

Environment variables on each site:

```
API_ORIGIN=https://influcon-api.onrender.com
NEXT_PUBLIC_API_BASE=/api
NEXT_PUBLIC_API_URL=https://influcon-api.onrender.com
```

### What Netlify does to the event stream

The browser reaches the API through `src/app/api/[...path]/route.ts`, which
on Netlify runs as a streaming function — and Netlify caps those at **60
seconds**. So the inbox's event stream is cut once a minute.

This is survivable and was checked rather than assumed: `EventSource`
reconnects by itself, the inbox re-reads the queue on every event it then
receives, and a 30-second fallback poll sits behind all of it. The visible
cost is a sub-second gap once a minute.

What to actually watch is **function invocations**, not the timeout. A
dashboard left open all day costs roughly:

- 60 stream reconnects an hour, and
- 120 polled calls an hour, from the 30-second fallback.

That is about 90,000 invocations a month for one person with a tab open
during business hours, against a free-tier allowance of around 125,000. One
user fits. Two do not. When that starts to bite, the fix is to slow the
fallback poll while the stream is healthy rather than to pay anybody.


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
