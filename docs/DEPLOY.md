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

Redis here is not a cache. It is the queue: every inbound customer message is
persisted and then handed to BullMQ, and the reply is produced by a worker
reading that queue. It also carries the inbox's live updates over pub/sub. If
Redis is wiped, nothing is lost — messages still sit in Postgres marked
`pending` and the scheduled sweep picks them up — but nothing moves until it
comes back.

### Create the database

1. Sign in at <https://console.upstash.com>.
2. **Create Database**. Name it `influcon-connect`.
3. **Primary region: Singapore (`ap-southeast-1`).** The same region as the
   Neon project and the Render service, so the queue round-trip stays inside
   one AWS region. Do not add a read region: a replica serves stale reads,
   and a queue read that is stale hands the same job out twice.
4. Leave **Eviction unchecked.** This is the one setting that can quietly
   break the product. Upstash's only eviction policy is `optimistic-volatile`,
   which drops keys at random, preferring ones that have a TTL — and BullMQ's
   job hashes are keys with a TTL. Eviction would therefore delete queued
   customer messages, at random, with no error raised anywhere. With eviction
   off, Upstash refuses writes once full instead, which surfaces as an
   enqueue failure the API already logs and retries.
5. Create it.

### Take the URL

On the database page, the **Redis** tab — not **REST** — gives a connection
string beginning `rediss://`. That is the one. BullMQ speaks the Redis wire
protocol, not HTTP, and the REST endpoint cannot do the blocking reads or the
pub/sub this depends on.

| Upstash gives you | Goes into Render as |
| --- | --- |
| `rediss://default:<password>@<host>.upstash.io:6379` | `REDIS_URL` |

`REDIS_TLS=true` is already set in `render.yaml`. The `rediss://` scheme and
that flag have to agree, and both say TLS.

### Check it before Render needs it

`ioredis` is already a dependency, so this runs from the repo root with
`REDIS_URL` exported:

```js
// probe.cjs
const Redis = require('ioredis');
const c = new Redis(process.env.REDIS_URL, { tls: {}, maxRetriesPerRequest: null });

(async () => {
  console.log('ping:', await c.ping());
  console.log('eval:', await c.eval("return redis.call('set', KEYS[1], ARGV[1])", 1, 'influcon:probe', 'ok'));
  console.log('read back:', await c.get('influcon:probe'));
  await c.del('influcon:probe');
  await c.quit();
})();
```

`PING` and the Lua `EVAL` are the two that matter. BullMQ does all of its
state transitions in Lua, so a Redis that answers `PING` but refuses `EVAL`
would pass the health check and then fail on the first customer message.

### The free tier will not hold a month of this

Better to know before it bites. An Upstash free database allows **500K
commands a month** and returns `ERR max requests limit exceeded` past it — it
does not slow down, it stops.

Measured rather than estimated: this stack idle, with no customers at all,
ran **735 Redis commands a minute** at BullMQ's defaults. That is roughly 32M
a month, 65× the allowance. Six queues each re-issuing a blocking read every
five seconds, plus a stalled-job sweep every thirty.

So `render.yaml` sets `QUEUE_DRAIN_DELAY_SECONDS=900` and
`QUEUE_STALLED_INTERVAL_SECONDS=300`, which puts idle at roughly 300–400K a
month. Under the cap, but most of it — leaving perhaps 100K for real traffic.
Enough for a demo and for weeks of testing. Not enough to leave running and
forget about.

The levers, in the order to reach for them:

- **Let the instance sleep.** Render's free web service stops after 15 minutes
  without traffic, and a stopped instance spends nothing in Redis. A
  round-the-clock keep-alive pinger is what turns this from free into
  expensive. Ping only during the hours a demo needs it.
- **Raise `QUEUE_STALLED_INTERVAL_SECONDS` to 600.** Not free: that value is
  how long a job whose process died waits before another worker takes it over.
- **Pay.** The cheapest **Fixed 250MB** plan is **$10/month** and does not
  meter commands at all. Upstash's own BullMQ page recommends exactly this.
  Note that adding a card moves *every* free resource on the account to
  pay-as-you-go, and that cannot be undone for one database at a time.

Raising `QUEUE_DRAIN_DELAY_SECONDS` further is nearly free, and the reason is
worth recording because it reads like a latency trade and is not one. A
worker blocks on `BZPOPMIN` against the queue's marker key, and enqueuing a
job `ZADD`s that marker. The waiting worker therefore wakes the instant work
arrives, whatever the timeout is, and a delayed job shortens the block to its
own due time. The drain delay only governs how often an idle worker
re-confirms that an empty queue is still empty. (`bullmq`,
`dist/cjs/classes/worker.js`, `waitForJob` and `getBlockTimeout`.)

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
log file at eleven at night. A free Sentry project takes two minutes: sign up,
pick the **Node.js** platform, and copy the DSN from **Settings → Projects →
Client Keys**. Ignore the setup snippet it offers; the wiring is already in
`backend/api/src/common/sentry.ts`.

What gets sent, and what does not, is worth knowing before pointing this at a
real project. Only two things are reported: an HTTP response that was a 5xx,
and a job that exhausted its retries — which is to say, a customer who never
got an answer. A 404 or a failed login is the system working.

Everything the SDK would collect about people is switched off explicitly, and
has to be. Sentry v11 reversed the old default: `sendDefaultPii` is gone, and
request bodies, cookies, headers, database query parameters, queue job
arguments, stack-frame locals and — the one that matters most here — AI
prompts and completions are all collected unless refused. In this product
those are the customer's message and the reply we wrote back. The refusal is
written out in full against `ExhaustiveDataCollection`, so that a later SDK
version adding a new category breaks the build instead of quietly turning it
on.

On top of that, every event is passed through `redactSecrets` before it
leaves the process. Telegram puts the bot token in the URL path, so an
ordinary network error quotes a credential; `pg` and `ioredis` quote
connection strings with the password in them. Verified on the wire against a
local endpoint standing in for Sentry, not assumed.

`META_*` and `RAZORPAY_*` are **not** required, because `WHATSAPP_ENABLED` and
`BILLING_ENABLED` both default to false. Switch either on and its secrets
become mandatory again. Do not invent placeholder values to get past a check:
a made-up app secret fails every signature test silently while reading, to the
next person, as configured.

The first build takes ten to fifteen minutes. 0.1 CPU compiles slowly.

### Where the migrations run, and why not where they should

Migrations belong in a pre-deploy step, so that a failure stops the release
before the new version serves a request against a schema it does not match.
Render documents `preDeployCommand` as "available for paid web services,
private services, and background workers". This is a free one, so the field
is not available — and being ignored rather than rejected is the outcome to
fear, since the service would then start happily against an unmigrated
database.

So the container's entrypoint runs them instead, immediately before `exec`ing
the API, switched on by `RUN_MIGRATIONS_ON_BOOT`. The cost is honest: this
happens on every boot rather than once per release, and a free instance boots
often because Render stops it after fifteen idle minutes. The runner is built
for that — session advisory lock, checksummed ledger, does nothing when there
is nothing to do — so the ordinary case is two queries. It is still the wrong
place. Move it back to `preDeployCommand` the day this service is paid for,
and turn the flag off in the same change.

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
where customers get onboarded. `seed-dev` cannot help: it writes a known
password and refuses to run against anything but a local host.

**Run this from your own machine, not from Render.** A free web service has
no shell: Render's SSH-and-Shell page marks both unsupported for free web
services, and one-off jobs are unavailable too. That turns out not to matter,
because the database is Neon rather than something inside Render's private
network, so a laptop can reach it directly with the same credentials the
service uses.

```bash
cd backend/api
DATABASE_MIGRATION_URL='postgresql://neondb_owner:...@ep-...neon.tech/neondb?sslmode=require' \
  node --experimental-strip-types scripts/bootstrap-admin.mts ops@influcon.in "InfluCon Operations"
```

Use the **direct** (non-pooled) URL, the one without `-pooler`. Note the
leading space if your shell is configured to keep credentials out of history.

It prints a generated password once. Copy it immediately — nothing stores it
and no route reads it back.

It refuses to run a second time. Further operators are added from inside the
console, where who added whom is recorded; a script run from a laptop records
nothing.

## 5. The two Next apps on Vercel

One Vercel project per app, both built by Vercel from this repository.

### Why not Netlify, when there are two netlify.toml files in the tree

Because Netlify stopped accepting deploys. The `netlify.toml` files and the
Netlify notes further down are kept on purpose: the two sites are still
live, serving the last build that got through, and everything those notes
record about pnpm workspaces and the Next adapter was learned the hard way.

What happened is worth reading before picking any free tier. Netlify's free
plan is no longer metered in build minutes; it is metered in **credits**,
one pool covering builds, bandwidth and function invocations together. Build
minutes were barely touched — 18 of 300 — and the pool still emptied, on a
week of ordinary pushes to a repository with two sites on it. Netlify
granted one automatic grace top-up, that went too, and then:

```
403 "Account credit usage exceeded - new deploys are blocked until credits are added"
```

Note *deploys*, not *builds*. Building locally and uploading the result does
not get around it — the upload is refused at the API. The pool resets on the
monthly usage date, which is a month you may not have.

Two sites on one repository is what made it expensive. A push anywhere in
the tree rebuilds **both**, whatever changed, and each is a full pnpm
workspace install plus a Next build.

### Project settings

| Setting                      | Dashboard                  | Console                  |
| ---------------------------- | -------------------------- | ------------------------ |
| Root Directory               | `frontend/dashboard`       | `frontend/console`       |
| Framework preset             | Next.js *(detected)*       | Next.js *(detected)*     |
| Install command              | from `vercel.json`         | from `vercel.json`       |
| Build command                | from `vercel.json`         | from `vercel.json`       |
| Output directory             | *(leave to the preset)*    | *(leave to the preset)*  |
| Include files outside root   | **on**                     | **on**                   |

Set the Root Directory to the app folder and leave the commands to
`vercel.json`. Both commands begin `cd ../..` and that is deliberate: this
is a pnpm workspace, `pnpm-lock.yaml` and `pnpm-workspace.yaml` are at the
repository root, and each app depends on local packages that resolve only
from there. Installing inside the app folder finds no lockfile.

"Include source files outside of the Root Directory" must stay **on**, for
the same reason — it is what puts the rest of the workspace in the build
container. Vercel turns it on by itself when it detects a workspace; check
it rather than trust it, because the failure is a resolution error deep in
the build log that reads like a missing dependency.

Leave the output directory alone. The Next preset finds `.next` under the
root directory; every host so far has punished stating it by hand.

If the build log shows **npm** installing rather than pnpm, Vercel has not
picked up `packageManager: "pnpm@10.30.1"` from the root `package.json`. The
symptom is an install that appears to succeed and a build that cannot
resolve `@influcon/shared/lead`, because npm did not link the workspace.
Set `ENABLE_EXPERIMENTAL_COREPACK=1` as an environment variable on the
project and redeploy.

### Why the build command ends in three dots

`pnpm --filter @influcon/dashboard... build` — the `...` is load-bearing.

`@influcon/shared` publishes compiled output from `dist/`, including the
`./lead` subpath both front ends import. `dist/` is gitignored, so a fresh
checkout has none, and building only the app fails with `Can't resolve
'@influcon/shared/lead'`. The suffix tells pnpm to build the app *and
everything it depends on*, in dependency order.

This is the class of bug that cannot be caught on a laptop, because a laptop
has `dist/` lying around from an earlier build and resolves it happily. To
see it, delete `packages/*/dist` first. The API image never hit it only
because its Dockerfile already builds the packages in a separate step.

### Environment variables

They are not the same on both projects. Setting one app's list on the other
leaves a variable missing, and missing variables here fail quietly — with a
fallback that looks like a working page.

**Dashboard:**

```
API_ORIGIN=https://influcon-api.onrender.com
NEXT_PUBLIC_API_BASE=/api
NEXT_PUBLIC_API_URL=https://influcon-api.onrender.com
```

**Console:**

```
API_ORIGIN=https://influcon-api.onrender.com
NEXT_PUBLIC_API_BASE=/api
NEXT_PUBLIC_DASHBOARD_URL=https://influcon-dashboard.vercel.app
```

What each is for, since three of them look interchangeable and none are:

- `API_ORIGIN` — server-side only. Where the `/api` route handler forwards
  to. Never reaches the browser.
- `NEXT_PUBLIC_API_BASE` — a **path**, `/api`, not a URL. The browser must
  call its own origin or the `SameSite=Lax` session cookie is not sent. Put
  the API's real URL here and sign-in appears to work, then every request
  after it is unauthenticated.
- `NEXT_PUBLIC_API_URL` — the API's real origin, dashboard only. It is the
  address baked into the widget snippet an owner copies onto their website,
  where it genuinely is a cross-origin call.
- `NEXT_PUBLIC_DASHBOARD_URL` — console only. Where to send someone who
  reaches the console and is not an InfluCon operator.

Set all three for **Production, Preview and Development**, or a preview
deployment serves a page that cannot reach the API and looks broken for no
visible reason.

`CORS_ALLOWED_ORIGINS` on the API does **not** need the front ends' origins.
The browser only ever calls each app's own `/api` route handler, which
forwards server-side. The one thing in that list that matters is the origin
of a customer's own website, for the widget.

### Hobby is non-commercial, and this is a commercial product

Vercel's terms limit the Hobby plan to personal, non-commercial use, and the
fair use guidelines say any commercial activity needs Pro or Enterprise. A
SaaS product sold to salons is commercial by that definition, whoever is
currently looking at it. Hobby is the right place to demo it and the wrong
place to run it for paying customers; Pro is the answer the day there is a
first one, not before.

### What a serverless host does to the event stream

The browser reaches the API through `src/app/api/[...path]/route.ts`, which
on either host runs as a streaming function with a duration cap, so the
inbox's event stream is cut and reconnected on a cycle.

Vercel's Hobby cap is **300 seconds**, and streaming counts against it. That
is five times Netlify's 60 and makes the reconnect cycle five times rarer,
but it does not remove it, so the handling stays as it was — and it was
checked rather than assumed: `EventSource` reconnects by itself, the inbox
re-reads the queue on every event it then receives, and a 30-second fallback
poll sits behind all of it. The visible cost is a sub-second gap every few
minutes.

What to actually watch is **invocations**, not the timeout. A dashboard left
open all day costs roughly 12 stream reconnects an hour at the 300-second
cap, plus 120 polled calls an hour from the fallback — about 95,000 a month
for one person with a tab open during business hours. Vercel's Hobby
allowance is around 1,000,000 invocations a month, against Netlify's
~125,000. One user fitted on Netlify and two did not; here there is room.
When it does start to bite, the fix is to slow the fallback poll while the
stream is healthy rather than to pay anybody.

### The Netlify road, and what it cost

Kept because every one of these cost half a day and none of them is a
configuration mistake you would spot by reading a log.

**Do not build these locally on Windows.** There are `pnpm deploy:dashboard`
/ `pnpm deploy:console` scripts and they work on macOS and Linux. On Windows
`@netlify/plugin-nextjs`, which is written for Netlify's own Linux builders,
produced three failures in a row against a pnpm workspace:

1. **`EPERM: operation not permitted, symlink`**, thousands of times. The
   plugin sets `output: 'standalone'` whatever the app config says, and the
   standalone step reproduces `node_modules` as symlinks. Windows refuses
   without Developer Mode or elevation. Fixable — turn on Developer Mode —
   and the next one appears.
2. **`Your publish directory was not found at
   ...\frontend\dashboard\frontend\dashboard\.next`.** A path from the UI
   concatenated onto a base the CLI had already set to the app folder.
3. **A deploy that reports `ready` and serves 404 for everything**, including
   `/_next/static`. `netlify api listSiteDeploys` showed `functions: []` —
   the adapter ran, emitted no server handler, and did not say so. The build
   flags showed `packagePath: frontend\dashboard`, with backslashes, in a
   plugin that joins paths with forward slashes.

The third has no workaround short of building on Linux.

**Base directory empty, package directory set** — not the other way round.
Netlify installs dependencies from the *base* directory, so pointing it at
the app folder leaves the install with no lockfile. The *package* directory
is what names the app, and it can only be set in the UI.

**The Git contributor block.** Netlify refused to build with "Unrecognized
Git contributor. This plan allows only verified contributors." Connecting
the GitHub account at team level did not clear it. Re-authoring the commits
to a verified identity did not clear it. **Making the repository public
did.** Netlify caches repository visibility from the time the site was
linked, so a push is needed afterwards before it notices.

**Leave the publish directory empty**, in the UI and in `netlify.toml`.
Netlify's Next adapter finds the output under the package directory by
itself, and a path stated by hand is concatenated onto whatever base the
build used.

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
