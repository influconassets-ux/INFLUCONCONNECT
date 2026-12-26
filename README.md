# InfluCon Connect

Multi-tenant AI customer assistant and Work Manager, built to
[PRD v1.4](docs/), [System Design v1.0](docs/) and [Scope of Work v1.0](docs/).

One platform, many client businesses. The AI replies on WhatsApp and website
chat from approved content, records leads, holds appointment slots, confirms
payments and follows up — with staff able to take over at any moment.

---

## Quick start

```bash
# 1. Infrastructure (Postgres + pgvector, Redis, MinIO)
pnpm infra:up

# 2. Configuration
cp .env.example .env
node -e "console.log('ENCRYPTION_KEY_K1=' + require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log('HASH_PEPPER=' + require('crypto').randomBytes(32).toString('base64'))"
# paste both into .env

# 3. Build, migrate, run
pnpm build
pnpm db:migrate
pnpm db:seed:dev    # a demo salon, and InfluCon's own workspace

# 4. Run, each in its own terminal
pnpm dev:api        # http://localhost:4000/health
pnpm dev:worker     # the queues
pnpm dev:dashboard  # http://localhost:3000  — the business
pnpm dev:console    # http://localhost:3001  — InfluCon
```

Verify the security foundation:

```bash
pnpm test              # unit tests, including the RBAC matrix
pnpm test:security     # guards, crypto, webhook signatures
pnpm --filter @influcon/db test   # cross-tenant isolation, against real Postgres
```

---

## Layout

```
backend/
  api/          NestJS: HTTP API, webhook gateway, realtime
  worker/       BullMQ processors: routing, AI, outbound, schedules
frontend/
  dashboard/    The customer's own screens  — inbox, assistant, leads, channels
  console/      InfluCon's own screens      — customers, support access, health, usage
packages/       Shared libraries, imported by name as @influcon/*
  web/          API client, wording helpers, design tokens      (browser)
  shared/       RBAC matrix, error taxonomy, tenant context, service window
  config/       Validated environment contract                  (backend only)
  providers/    WhatsApp, Telegram and model clients            (backend only)
  db/           Drizzle schema, SQL migrations, RLS policies    (backend only)
infra/          docker-compose, Postgres bootstrap
docs/           PRD, System Design, Scope of Work, work tracker
```

### Why two front ends

InfluCon sells this; a salon uses it. They are different jobs, so they are
different apps on different origins — not one app with a permission-gated
tab. An operator signed into the console has no inbox, and the console's
navigation offers none; a salon owner who reaches the console is told what
it is and sent back. The API refuses every `/console/*` route to any role
but `influcon_admin` regardless of which app asks.

Customers themselves never see either. They arrive through a channel —
WhatsApp, Telegram, or the chat box on the business's own website — all of
which the API serves directly.

|                      | Port | Who signs in                  |
| -------------------- | ---- | ----------------------------- |
| `frontend/dashboard` | 3000 | The business: owner and staff |
| `frontend/console`   | 3001 | InfluCon operators            |

Both import `@influcon/web`, which holds the API client, the handful of
helpers that turn machine values into words a person reads, and
`base.css` — the tokens and the devices both use. Anything one screen
invented stays with that app: the inbox's queue and the pipeline's columns
are in `dashboard.css`, the console's gauges in `console.css`. A change to
one cannot quietly reach the other.

`backend/` and `frontend/` are split so it is obvious which side a change
touches. `config/`, `providers/` and `db/` are backend-only and marked
above; keeping them out of a browser bundle is deliberate, since `db/`
carries the schema and RLS policies and `config/` reads secrets from the
environment.

Numbering follows the Scope of Work: `1.4.5` means phase 1, package 4, task 5.
Commits and branches reference it, so every change traces to a task and a PRD
requirement. The order the packages are built in is in
[BUILD-ORDER.md](docs/BUILD-ORDER.md).

---

## How tenant isolation works

This is the part worth understanding before changing anything.

**The database is the authority, not the application.** Every workspace-scoped
table has row-level security enabled _and forced_, with a policy comparing
`workspace_id` to a transaction-local session variable. The API connects as
`influcon_app`, a role with no `BYPASSRLS` and no DDL rights. If the variable
is unset, policies evaluate false and queries return nothing.

Consequences worth stating plainly:

- Forgetting `WHERE workspace_id = ...` in a query is an **empty result set**,
  not a data leak.
- `DatabaseService` refuses to boot if it is connected as a superuser or any
  role that can bypass RLS — a misconfigured connection string fails loudly at
  startup rather than silently disabling every policy.
- Feature code cannot obtain a raw connection. It calls `tenant()` or, rarely
  and visibly, `system(reason)`.

Three independent layers guard each request, weakest first:

| Layer              | Question it answers                      | Where                                                             |
| ------------------ | ---------------------------------------- | ----------------------------------------------------------------- |
| `PermissionsGuard` | May this role do this at all?            | [rbac.ts](packages/shared/src/rbac.ts)                            |
| Service layer      | Is this specific record theirs?          | feature modules                                                   |
| Row-level security | Does this row belong to their workspace? | [0001_foundation.sql](packages/db/migrations/0001_foundation.sql) |

A bug in any one layer is contained by the others.

---

## Channels (work package 1.2)

WhatsApp arrives through Meta's official Cloud API and the website widget
through a public endpoint of our own. Both land in the same conversation.

**The 24-hour rule (CH-01).** Meta allows free-form replies only within 24
hours of the customer's last message; after that, only an approved template.
The rule is decided in one pure, tested place
([service-window.ts](packages/shared/src/service-window.ts)) **and** enforced
by a database trigger, so no code path — a queue retry ten minutes later
included — can send free text outside the window.

**Saved once (1.2.1).** Meta's delivery is at-least-once. Every write on the
inbound path is idempotent at the database through a unique constraint, not
by checking first and writing after, which races itself under redelivery.

**The widget (CH-02).** One line on the customer's site:

```html
<script src=https://api.example.com/widget/embed/pk_your_key.js defer></script>
```

The site key is public and authorises nothing. The control is an exact-match
origin allowlist, checked on every request and again against the origin
recorded when the session was opened, so a stolen token cannot be replayed
from another page.

---

## Security decisions, and why

| Decision                                        | Reasoning                                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Opaque server-side sessions, not JWTs           | The product needs instant revocation — staff removal, grant expiry, takeover. A stateless token valid until expiry cannot deliver it. |
| Session tokens stored as HMAC, not plaintext    | A leaked database backup yields no usable sessions.                                                                                   |
| Argon2id at 64 MiB, 3 iterations                | Above the OWASP baseline; multiplies offline cracking cost.                                                                           |
| AES-256-GCM with AAD binding                    | Ciphertext is bound to its purpose and row, so a token cannot be moved between tenants and decrypted.                                 |
| Key id travels with ciphertext                  | Rotation is additive; old data stays readable while re-wrap runs.                                                                     |
| Signatures verified over the **raw** body       | Re-serialising JSON breaks signatures, and that break usually gets "fixed" by disabling the check.                                    |
| `timingSafeEqual` everywhere, strict hex decode | `Buffer.from('zz','hex')` silently yields empty bytes, which would compare equal.                                                     |
| Webhook idempotency in the database             | At-least-once delivery is safe: a replayed payment notice confirms once.                                                              |
| No double booking via `EXCLUDE USING gist`      | Holds under any concurrency without application locking, and even if a bug skips the service layer.                                   |
| Money as `bigint` minor units                   | Never a float. The driver returns it as a string so precision survives.                                                               |
| Generic 404 for forbidden records               | Returning 403 would confirm what exists in another workspace.                                                                         |
| Errors split public / log messages              | Unmapped errors become a flat 500 with a correlation id — nothing unreviewed reaches a client.                                        |
| Default-deny guards, global                     | Exposing a route takes an explicit `@Public()`, visible in review.                                                                    |
| Postinstall scripts blocked by default          | A transitive postinstall is arbitrary code execution at build time.                                                                   |

---

## Status

**Done.** 1.1 platform base: environment contract, multi-tenant schema with
enforced RLS, migration runner, crypto services, sessions and guards, webhook
signature verification, error boundary, redacted logging, health endpoints,
local infrastructure and CI. 1.2 WhatsApp and website chat: Cloud API ingest,
send with delivery status, the 24-hour rule, the widget and channel setup.
1.3 team inbox: the queue, the conversation screen, takeover and hand-back,
drafts, notes, alerts, the idle sweep, signing in, and the website chat
bubble a visitor actually types into.
1.4 knowledge and the AI agent: the approval queue for what the assistant may
say, lexical and fuzzy retrieval over approved passages only, a model pool
that fails over and falls back to quoting a source, the send/draft/handover
decision as pure rules, the 50-question test that gates unsupervised sending,
and the unanswered-question list.

**Next.** 1.5 leads.

One task in 1.4 is **not** built: 1.4.6 voice notes (speech-to-text). It needs
a transcription provider and WhatsApp media download; the env contract has the
key slot, nothing reads it yet.

The assistant answers only from text an owner has **approved**. Retrieval reads
a single view, `approved_knowledge`, which carries the approval condition in
its own definition, so unapproved text is not reachable by a route that forgets
to filter. It may send on its own only after it has answered 50 test questions
through the same queue, retrieval and rules that serve a real customer, and
changing its tone, rules or models clears that pass and returns it to drafts.
Low confidence produces a draft, not a handover; a risk in the customer's own
words produces a handover before anything else is considered.

A takeover is **held, not owned** (1.3.2). Once a staff member takes over,
the AI is silent — re-read in the sending transaction and enforced again by
a trigger. But a takeover that never ends is a customer left waiting on
somebody who has gone home, so it ends three ways: the staff member hands it
back, the sweep returns it after the workspace's idle window, or their
session lapses. Conversations taken over for a complaint, a safety risk or
an explicit request for a human are **never** returned automatically; they
escalate to the owner instead. The rules are pure functions in
[handover.ts](packages/shared/src/handover.ts); the worker applies them.

Build order is set by [BUILD-ORDER.md](docs/BUILD-ORDER.md), not by the Scope
of Work timeline. Chat and support first (1.3 to 1.9, then the pilot), then
leads, campaigns and calls (3.5, 4.1, 4.2), then Work Manager last (3.1 to
3.3). Package numbers are unchanged.

---

## Conventions

- **No unscoped query can read a tenant table.** Row-level security filters
  it to nothing, silently — which is how the widget-session lookup (0007),
  the session lookup (0009) and the inbox sweep (0010) each came to do
  nothing at all while reporting success. Crossing the tenant line is always
  a narrow `SECURITY DEFINER` function with a pinned `search_path`, revoked
  from PUBLIC, returning the least it can.

- Every workspace-scoped table carries `workspace_id`, `created_at`,
  `updated_at`, and is registered with `app_enable_tenant_rls()`.
- SQL migrations are the source of truth for DDL; Drizzle mirrors them for
  type-safe queries. Applied migrations are immutable — add a new one.
- `audit_log` and `message` are append-only, enforced by trigger and by
  revoked privileges.
- Secrets never enter logs. The redaction list is in
  [logger.config.ts](backend/api/src/common/logger.config.ts); extend it when you
  add a sensitive field.
