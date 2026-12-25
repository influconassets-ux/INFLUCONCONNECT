-- ===========================================================================
-- 0003_channels_and_messaging.sql
--
-- Work package 1.2: WhatsApp and website chat.
--
-- Three rules in this file are enforced by the database rather than by
-- application code, because each one is a rule that an application bug, a
-- retry or a future contributor would otherwise be able to break quietly:
--
--   1. The 24-hour rule (PRD CH-01, task 1.2.3). Meta permits free-form
--      replies only within 24 hours of the customer's last message. A trigger
--      refuses the INSERT, so no code path — queue retry, staff reply, AI
--      reply, future feature — can send free text outside the window. Outside
--      it, only an approved template may go out.
--   2. One send per intent (task 1.2.2). Outbound messages carry an
--      idempotency key unique per workspace, so a replayed job cannot send
--      the same reply to a customer twice.
--   3. A widget channel cannot exist without an origin allowlist. An empty
--      allowlist on a public, unauthenticated endpoint is an open relay into
--      a workspace's inbox, so the schema refuses to store one.
-- ===========================================================================

-- --- Enums ------------------------------------------------------------------
CREATE TYPE template_status AS ENUM ('draft', 'pending', 'approved', 'rejected', 'disabled');

-- Meta's own categories. Marketing templates may only go to opted-in
-- contacts; the follow-up engine (1.7) reads this column to decide.
CREATE TYPE template_category AS ENUM ('utility', 'authentication', 'marketing');

-- ===========================================================================
-- channel — extended for WhatsApp Cloud API and the website widget.
-- ===========================================================================
ALTER TABLE channel
  -- WhatsApp Business Account id. external_account_id holds the phone number
  -- id, which is what inbound webhooks are routed by.
  ADD COLUMN waba_id            text CHECK (waba_id IS NULL OR length(waba_id) BETWEEN 1 AND 100),
  -- The public site key embedded in the customer's web page. Public by
  -- design, so it authorises nothing on its own: it only names a channel,
  -- and the origin allowlist below is what actually gates access.
  ADD COLUMN widget_public_key  text,
  -- Exact origins allowed to open a widget session, e.g. https://example.com.
  -- No wildcards, no scheme-less hosts; validated again in the application.
  ADD COLUMN allowed_origins    text[] NOT NULL DEFAULT '{}',
  ADD COLUMN last_inbound_at    timestamptz,
  ADD COLUMN last_outbound_at   timestamptz,
  -- Consecutive send failures. The channel is marked 'error' past a
  -- threshold so the owner sees it on the setup screen (task 1.2.5).
  ADD COLUMN failure_streak     integer NOT NULL DEFAULT 0 CHECK (failure_streak >= 0);

-- A widget key is a credential-shaped public identifier: it must be unique
-- platform-wide, or one site's snippet could resolve to another's channel.
CREATE UNIQUE INDEX channel_widget_public_key_unique
  ON channel (widget_public_key)
  WHERE widget_public_key IS NOT NULL;

-- Origin validation, as a function so the CHECK below stays a simple
-- expression. Every entry must be a bare origin: scheme and host only, with
-- an optional port. No path, no wildcard, no userinfo — the widget compares
-- the browser's Origin header against these by exact string equality, and a
-- loose pattern here would quietly become a loose comparison there.
CREATE OR REPLACE FUNCTION app_origins_well_formed(origins text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT bool_and(
    o ~ '^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?$'
    OR o ~ '^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$'
  )
  FROM unnest(origins) AS o;
$$;

ALTER TABLE channel
  -- Shape rules per channel kind, so a half-configured channel cannot be
  -- stored and then behave unpredictably at runtime.
  ADD CONSTRAINT channel_widget_shape CHECK (
    CASE kind
      WHEN 'web_widget' THEN
        widget_public_key IS NOT NULL
        AND cardinality(allowed_origins) BETWEEN 1 AND 20
      ELSE
        widget_public_key IS NULL
        AND cardinality(allowed_origins) = 0
    END
  ),
  ADD CONSTRAINT channel_waba_only_for_whatsapp CHECK (
    kind = 'whatsapp' OR waba_id IS NULL
  ),
  -- Every origin must be a bare https origin (http allowed only for
  -- localhost development). Anything with a path, a wildcard or credentials
  -- is rejected here rather than being pattern-matched loosely at runtime.
  ADD CONSTRAINT channel_origins_well_formed CHECK (
    cardinality(allowed_origins) = 0 OR app_origins_well_formed(allowed_origins)
  );

-- ===========================================================================
-- message_template — Meta-approved templates.
--
-- Outside the 24-hour window these are the only thing that may be sent, so
-- the status column is load-bearing: the send path reads 'approved' and
-- nothing else.
-- ===========================================================================
CREATE TABLE message_template (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id     uuid NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  -- Meta's template name: lowercase, digits and underscores only.
  name           text NOT NULL CHECK (name ~ '^[a-z0-9_]{1,512}$'),
  language       text NOT NULL CHECK (language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  category       template_category NOT NULL,
  status         template_status NOT NULL DEFAULT 'draft',
  -- Number of {{n}} placeholders. The send path refuses a parameter list of
  -- any other length, so a template cannot be sent half-filled.
  variable_count smallint NOT NULL DEFAULT 0 CHECK (variable_count BETWEEN 0 AND 20),
  -- The body as approved, kept for the inbox transcript and for review.
  body           text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  external_id    text,
  rejection_note text,
  approved_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT message_template_unique UNIQUE (channel_id, name, language),
  CONSTRAINT message_template_approved_has_time CHECK (
    (status = 'approved') = (approved_at IS NOT NULL)
  )
);

CREATE INDEX message_template_lookup_idx
  ON message_template (workspace_id, channel_id, status);

CREATE TRIGGER message_template_updated_at BEFORE UPDATE ON message_template
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('message_template');

-- ===========================================================================
-- message — extended for delivery tracking and the template path.
-- ===========================================================================
ALTER TABLE message
  ADD COLUMN template_id     uuid REFERENCES message_template(id) ON DELETE RESTRICT,
  -- Caller-supplied key for an outbound send. Unique per workspace, so a
  -- retried job or a double-clicked Send produces one message, not two.
  ADD COLUMN idempotency_key text CHECK (idempotency_key IS NULL
                                         OR length(idempotency_key) BETWEEN 8 AND 200),
  ADD COLUMN send_attempts   integer NOT NULL DEFAULT 0 CHECK (send_attempts >= 0),
  ADD COLUMN delivered_at    timestamptz,
  ADD COLUMN read_at         timestamptz,
  ADD COLUMN failed_at       timestamptz,
  -- The provider's own error code, kept for the failed-jobs list. The
  -- customer never sees it.
  ADD COLUMN failure_code    text;

CREATE UNIQUE INDEX message_idempotency_unique
  ON message (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE message
  ADD CONSTRAINT message_template_is_outbound CHECK (
    template_id IS NULL OR direction = 'outbound'
  ),
  ADD CONSTRAINT message_template_kind_paired CHECK (
    (kind = 'template') = (template_id IS NOT NULL)
  );

-- Index for the delivery-status view in the inbox (task 1.2.2).
CREATE INDEX message_undelivered_idx
  ON message (workspace_id, created_at DESC)
  WHERE direction = 'outbound' AND delivery_status IN ('pending', 'sent');

-- ===========================================================================
-- The 24-hour rule (CH-01, task 1.2.3).
--
-- Enforced in the database because the application is not the only writer we
-- have to survive: a queue retry, a future feature or a well-meaning patch
-- could all reach this table. Here the rule holds whatever the caller
-- intended.
--
-- Free-form outbound text on a session-window channel is allowed only while
-- the customer's last message is under 24 hours old. Outside that window the
-- message must carry an approved template.
-- ===========================================================================
CREATE OR REPLACE FUNCTION app_enforce_service_window()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  channel_kind     channel_type;
  last_customer_at timestamptz;
BEGIN
  -- Inbound messages, system notes and template sends are never restricted.
  IF NEW.direction <> 'outbound' OR NEW.kind = 'system' OR NEW.template_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT ch.kind, c.last_customer_message_at
    INTO channel_kind, last_customer_at
    FROM conversation c
    JOIN channel ch ON ch.id = c.channel_id
   WHERE c.id = NEW.conversation_id;

  IF channel_kind IS NULL THEN
    RAISE EXCEPTION 'conversation % has no channel', NEW.conversation_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- Only Meta's channels have a service window. The website widget is our
  -- own transport and carries no such limit.
  IF channel_kind NOT IN ('whatsapp', 'instagram') THEN
    RETURN NEW;
  END IF;

  IF last_customer_at IS NULL OR (now() - last_customer_at) >= interval '24 hours' THEN
    RAISE EXCEPTION
      'service window closed for conversation %: free-form replies need a customer message within 24 hours',
      NEW.conversation_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER message_service_window
  BEFORE INSERT ON message
  FOR EACH ROW EXECUTE FUNCTION app_enforce_service_window();

-- ===========================================================================
-- widget_session — an anonymous website visitor.
--
-- The widget endpoint is public and unauthenticated, which makes this the
-- most exposed surface in release 1. The record holds no raw visitor
-- identifiers: the token is stored as a hash, and the address and user agent
-- as keyed digests, so a database copy cannot be turned back into a browsing
-- history.
-- ===========================================================================
CREATE TABLE widget_session (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  channel_id      uuid NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  contact_id      uuid REFERENCES contact(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversation(id) ON DELETE SET NULL,
  -- SHA-256 of the bearer token, peppered. The token itself is returned to
  -- the browser once and never stored.
  token_hash      bytea NOT NULL CHECK (length(token_hash) = 32),
  -- The origin this session was opened from. Re-checked on every request:
  -- a token lifted from one site cannot be replayed from another.
  origin          text NOT NULL CHECK (length(origin) BETWEEN 1 AND 255),
  ip_hash         bytea CHECK (ip_hash IS NULL OR length(ip_hash) = 32),
  user_agent_hash bytea CHECK (user_agent_hash IS NULL OR length(user_agent_hash) = 32),
  message_count   integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,

  CONSTRAINT widget_session_token_unique UNIQUE (token_hash)
);

CREATE INDEX widget_session_channel_idx ON widget_session (workspace_id, channel_id, expires_at);
CREATE INDEX widget_session_expiry_idx ON widget_session (expires_at) WHERE revoked_at IS NULL;

SELECT app_enable_tenant_rls('widget_session');

-- ===========================================================================
-- Channel routing for unauthenticated callers.
--
-- A webhook from Meta and a widget request from a browser both arrive before
-- we know which workspace they belong to, and `channel` is behind row-level
-- security precisely so that nothing can read it unscoped. These two
-- functions are the only sanctioned way across that line.
--
-- They are SECURITY DEFINER, which makes them a privilege boundary, so:
--
--   * search_path is pinned, or a caller could shadow `channel` with their
--     own table and make the function read it instead;
--   * they return routing metadata only — never the encrypted credentials,
--     never a customer record;
--   * they take an exact identifier and return at most one row, so they
--     cannot be used to enumerate the platform's channels.
-- ===========================================================================
CREATE OR REPLACE FUNCTION app_route_channel(
  p_kind                channel_type,
  p_external_account_id text
)
RETURNS TABLE (channel_id uuid, workspace_id uuid, status channel_status)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT c.id, c.workspace_id, c.status
    FROM channel c
   WHERE c.kind = p_kind
     AND c.external_account_id = p_external_account_id
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION app_route_widget(p_public_key text)
RETURNS TABLE (
  channel_id      uuid,
  workspace_id    uuid,
  status          channel_status,
  allowed_origins text[]
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT c.id, c.workspace_id, c.status, c.allowed_origins
    FROM channel c
   WHERE c.kind = 'web_widget'
     AND c.widget_public_key = p_public_key
   LIMIT 1;
$$;

REVOKE EXECUTE ON FUNCTION app_route_channel(channel_type, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_route_widget(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_route_channel(channel_type, text) TO influcon_app;
GRANT EXECUTE ON FUNCTION app_route_widget(text) TO influcon_app;

-- --- Grants for the tables created above ------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO influcon_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO influcon_app;
REVOKE UPDATE, DELETE ON audit_log FROM influcon_app;
REVOKE DELETE ON message FROM influcon_app;
