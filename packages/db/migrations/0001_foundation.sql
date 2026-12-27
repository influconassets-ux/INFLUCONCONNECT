-- ===========================================================================
-- 0001_foundation.sql
--
-- Roles, extensions, tenancy primitives and the audit spine.
--
-- Security model in one paragraph: the application connects as a role that
-- holds NO BYPASSRLS and owns nothing. Every workspace-scoped table has RLS
-- enabled AND forced, with a policy that compares the row's workspace_id to a
-- session variable set inside the transaction. If the variable is unset, the
-- policy evaluates to false and the query returns zero rows. There is no
-- application code path that can turn this off.
-- ===========================================================================

-- --- Extensions -------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS "pgcrypto";    -- gen_random_uuid, digest
CREATE EXTENSION IF NOT EXISTS "btree_gist";  -- exclusion constraints on bookings
CREATE EXTENSION IF NOT EXISTS "citext";      -- case-insensitive email
CREATE EXTENSION IF NOT EXISTS "vector";      -- pgvector knowledge index

-- --- Roles ------------------------------------------------------------------
-- influcon_migrator : owns the schema, runs DDL. Used only by the migrator.
-- influcon_app      : the application. DML only, always subject to RLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'influcon_migrator') THEN
    CREATE ROLE influcon_migrator NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'influcon_app') THEN
    CREATE ROLE influcon_app NOLOGIN;
  END IF;
END
$$;

-- The application role must never be able to see past RLS.
--
-- NOSUPERUSER is set separately, and its failure tolerated, because only a
-- real superuser may touch the SUPERUSER attribute — and managed Postgres
-- (Neon, Supabase, RDS) gives you a privileged role that is not one. Running
-- the three portable attributes together and this one apart is what lets the
-- same migration apply on a laptop and on a hosted database.
--
-- Tolerating the failure is not the same as dropping the guarantee. What
-- matters is whether the role IS a superuser, not whether we were allowed to
-- say so, and that is asserted below. The API and the worker check it again
-- at startup and refuse to run if it is wrong.
ALTER ROLE influcon_app NOBYPASSRLS NOCREATEDB NOCREATEROLE;

DO $$
BEGIN
  BEGIN
    EXECUTE 'ALTER ROLE influcon_app NOSUPERUSER';
  EXCEPTION
    WHEN insufficient_privilege THEN
      -- Expected on managed Postgres. Verify rather than assume.
      NULL;
  END;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'influcon_app' AND rolsuper) THEN
    RAISE EXCEPTION
      'influcon_app is a superuser and this migration cannot demote it. Every '
      'row-level security policy below would be decorative. Recreate the role '
      'without SUPERUSER before migrating.';
  END IF;
END
$$;

-- Nobody gets to create objects in `public` by default.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO influcon_app;

-- --- Tenancy primitives -----------------------------------------------------

-- The session variable every policy reads. `app.workspace_id` is set with
-- set_config(..., true) so it is scoped to the transaction and cannot leak
-- across pooled connections.
CREATE OR REPLACE FUNCTION app_current_workspace_id()
RETURNS uuid
LANGUAGE sql
STABLE
-- An empty or malformed value yields NULL rather than an error, so a policy
-- comparing against it is simply false and the query returns nothing.
AS $$
  SELECT NULLIF(current_setting('app.workspace_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION app_current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid;
$$;

-- Applied to every workspace-scoped table. Keeping it in one function means
-- the isolation rule is written once and cannot drift table to table.
CREATE OR REPLACE FUNCTION app_enable_tenant_rls(target_table regclass)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  policy_name text := 'tenant_isolation';
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
  -- FORCE applies the policy to the table owner too, so a mistake that runs
  -- application queries as the owner does not silently expose every tenant.
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table);
  EXECUTE format('DROP POLICY IF EXISTS %I ON %s', policy_name, target_table);
  EXECUTE format(
    'CREATE POLICY %I ON %s
       USING (workspace_id = app_current_workspace_id())
       WITH CHECK (workspace_id = app_current_workspace_id())',
    policy_name, target_table
  );
END
$$;

-- --- Shared trigger ---------------------------------------------------------
CREATE OR REPLACE FUNCTION app_set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- Blocks UPDATE and DELETE outright. Used on append-only tables.
CREATE OR REPLACE FUNCTION app_forbid_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only; % is not permitted',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;

-- --- Enums ------------------------------------------------------------------
CREATE TYPE user_role          AS ENUM ('staff', 'owner', 'influcon_admin');
CREATE TYPE workspace_status   AS ENUM ('provisioning', 'active', 'suspended', 'closed');

-- ===========================================================================
-- workspace — the tenant root. Deliberately NOT subject to tenant RLS on
-- workspace_id (it has none); access is constrained by membership instead.
-- ===========================================================================
CREATE TABLE workspace (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  slug          citext NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),
  timezone      text NOT NULL DEFAULT 'Asia/Kolkata',
  status        workspace_status NOT NULL DEFAULT 'provisioning',
  feature_flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Quiet hours are stored as local wall-clock times in `timezone`.
  quiet_hours   jsonb NOT NULL DEFAULT '{"start":"21:00","end":"09:00"}'::jsonb,
  -- Message retention. NULL means "undecided"; the sweeper skips those rows
  -- rather than guessing. Settled in phase 0 (System Design, section 20).
  retention_days integer CHECK (retention_days IS NULL OR retention_days BETWEEN 30 AND 3650),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER workspace_updated_at
  BEFORE UPDATE ON workspace
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

ALTER TABLE workspace ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace FORCE ROW LEVEL SECURITY;

-- A workspace row is visible only to the session already scoped to it.
CREATE POLICY workspace_self ON workspace
  USING (id = app_current_workspace_id())
  WITH CHECK (id = app_current_workspace_id());

-- ===========================================================================
-- app_user — a person. Scoped to exactly one workspace: an InfluCon operator
-- who supports three businesses holds three rows, so revoking access to one
-- never touches the others.
-- ===========================================================================
CREATE TABLE app_user (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  email              citext NOT NULL CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  role               user_role NOT NULL,
  -- Argon2id encoded hash. NULL means the account cannot sign in with a
  -- password yet (invited but not activated).
  password_hash      text,
  -- TOTP secret, AES-256-GCM encrypted by the application. Never plaintext.
  totp_secret_enc    text,
  totp_enabled       boolean NOT NULL DEFAULT false,
  -- Hashed single-use recovery codes.
  recovery_codes     text[] NOT NULL DEFAULT '{}',
  failed_login_count integer NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
  locked_until       timestamptz,
  last_active_at     timestamptz,
  deactivated_at     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  -- One identity per workspace, not globally: the same person may hold an
  -- account in several workspaces.
  CONSTRAINT app_user_email_per_workspace UNIQUE (workspace_id, email)
);

CREATE INDEX app_user_workspace_role_idx ON app_user (workspace_id, role)
  WHERE deactivated_at IS NULL;

CREATE TRIGGER app_user_updated_at
  BEFORE UPDATE ON app_user
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

SELECT app_enable_tenant_rls('app_user');

-- ===========================================================================
-- user_session — opaque server-side sessions.
--
-- The raw token never touches the database. We store HMAC(token, pepper), so
-- a stolen database dump cannot be replayed as a live session.
-- ===========================================================================
CREATE TABLE user_session (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  token_hash      bytea NOT NULL UNIQUE,
  -- Sessions start partially authenticated and are upgraded once the second
  -- factor is verified. A half-authenticated session may call only the
  -- 2FA endpoints.
  mfa_satisfied   boolean NOT NULL DEFAULT false,
  ip_hash         bytea,
  user_agent_hash bytea,
  issued_at       timestamptz NOT NULL DEFAULT now(),
  -- Sliding window: refreshed on use, never beyond absolute_expires_at.
  expires_at      timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text,

  CONSTRAINT user_session_window CHECK (expires_at <= absolute_expires_at)
);

CREATE INDEX user_session_user_idx ON user_session (workspace_id, user_id)
  WHERE revoked_at IS NULL;
CREATE INDEX user_session_expiry_idx ON user_session (expires_at)
  WHERE revoked_at IS NULL;

SELECT app_enable_tenant_rls('user_session');

-- ===========================================================================
-- support_grant — an owner's time-boxed consent for InfluCon support access.
-- PRD section 4: "Access expires automatically and is recorded."
-- ===========================================================================
CREATE TABLE support_grant (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  granted_by     uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  granted_to     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  reason         text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),

  -- A grant can never be open-ended. The upper bound is enforced in the
  -- service layer; the lower bound is enforced here.
  CONSTRAINT support_grant_future CHECK (expires_at > created_at)
);

CREATE INDEX support_grant_live_idx ON support_grant (workspace_id, granted_to, expires_at)
  WHERE revoked_at IS NULL;

SELECT app_enable_tenant_rls('support_grant');

-- ===========================================================================
-- audit_log — append-only record of consequential actions.
--
-- PRD section 17: "Logins, exports, rule changes and support access are
-- recorded." Append-only is enforced by trigger, not by convention.
-- ===========================================================================
CREATE TABLE audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  -- NULL for system-initiated actions (schedulers, webhook processors).
  actor_user_id  uuid REFERENCES app_user(id) ON DELETE SET NULL,
  actor_role     user_role,
  action         text NOT NULL CHECK (length(action) BETWEEN 3 AND 100),
  target_type    text NOT NULL CHECK (length(target_type) BETWEEN 1 AND 100),
  target_id      text,
  -- Values are redacted by the application before they reach this column.
  old_value      jsonb,
  new_value      jsonb,
  request_id     uuid,
  ip_hash        bytea,
  occurred_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_log_workspace_time_idx ON audit_log (workspace_id, occurred_at DESC);
CREATE INDEX audit_log_action_idx ON audit_log (workspace_id, action, occurred_at DESC);

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();

SELECT app_enable_tenant_rls('audit_log');

-- ===========================================================================
-- webhook_event — the idempotency ledger for every inbound provider notice.
--
-- System Design section 17: "Each job checks a unique ID first, so running
-- twice does not reply, book or assign twice." This table is that check.
--
-- Not workspace-scoped: a webhook is recorded before we know which workspace
-- it belongs to. It holds no personal data, only provider identifiers.
-- ===========================================================================
CREATE TYPE webhook_provider AS ENUM ('meta', 'telegram', 'razorpay', 'widget');
CREATE TYPE webhook_state    AS ENUM ('received', 'processed', 'failed', 'ignored');

CREATE TABLE webhook_event (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider      webhook_provider NOT NULL,
  -- The provider's own event id. The unique constraint is what makes replay
  -- and at-least-once delivery safe.
  external_id   text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 500),
  workspace_id  uuid REFERENCES workspace(id) ON DELETE SET NULL,
  state         webhook_state NOT NULL DEFAULT 'received',
  payload_hash  bytea NOT NULL,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error    text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,

  CONSTRAINT webhook_event_unique UNIQUE (provider, external_id)
);

CREATE INDEX webhook_event_pending_idx ON webhook_event (state, received_at)
  WHERE state IN ('received', 'failed');

-- ===========================================================================
-- Privileges
--
-- The application role gets DML on tables and nothing else. No TRUNCATE, no
-- REFERENCES, no DDL. Sequence usage is granted so identity columns work.
-- ===========================================================================
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO influcon_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO influcon_app;

-- audit_log is append-only even at the privilege level, belt and braces with
-- the trigger above.
REVOKE UPDATE, DELETE ON audit_log FROM influcon_app;

-- Future tables inherit the same grants.
--
-- Default privileges attach to the role that CREATES an object, so they have
-- to name whoever actually runs the migrations. On a laptop that is
-- influcon_migrator. On managed Postgres it is the provider's own owner role
-- — neondb_owner, postgres, whatever they call it — and setting defaults for
-- a role you are only an administrator of is refused outright.
--
-- So both are set: the migrator, if we are permitted, and the role in hand,
-- always. None of this is load-bearing — every table created later is also
-- granted explicitly, by name or by ON ALL TABLES — but a table added in
-- future with neither would silently be unreadable by the application, and
-- this is the net that catches it.
DO $$
DECLARE
  grants text[] := ARRAY[
    'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO influcon_app',
    'GRANT USAGE, SELECT ON SEQUENCES TO influcon_app'
  ];
  g text;
BEGIN
  FOREACH g IN ARRAY grants LOOP
    BEGIN
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE influcon_migrator IN SCHEMA public ' || g;
    EXCEPTION
      WHEN insufficient_privilege THEN
        -- Expected wherever the migrations are not run as influcon_migrator.
        NULL;
    END;

    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public %s', current_user, g
    );
  END LOOP;
END
$$;
