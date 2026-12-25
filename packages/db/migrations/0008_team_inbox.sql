-- ===========================================================================
-- 0008_team_inbox.sql
--
-- Work package 1.3: team inbox.
--
-- The rule this file exists to protect is IN-02: once a staff member takes
-- over a conversation, the AI must not send on it again. The application
-- re-reads `ai_enabled` inside the sending transaction, but a rule that
-- matters this much is enforced here as well, by a trigger, so that no code
-- path — a queued retry written before the takeover, a future feature, a
-- careless migration — can put an AI reply into a conversation a human is
-- holding.
--
-- The second concern is the other half of that rule, raised during review:
-- a staff member who takes over and then becomes unavailable leaves the
-- customer with nobody answering, because the takeover has locked the AI
-- out. So a takeover is no longer permanent. It ends when:
--
--   1. the staff member hands it back, deliberately;
--   2. the staff member goes idle while the customer is waiting, and the
--      workspace's auto-return window passes;
--   3. their session ends and the sweep finds the conversation unheld.
--
-- Case 2 is deliberately refused for conversations taken over because of a
-- complaint, a refund or a safety risk. Handing those back to the AI
-- automatically is worse than a delay: it answers cheerfully over a customer
-- who asked for a human. Those alert harder instead, and only a person can
-- return them.
-- ===========================================================================

-- --- Enums ------------------------------------------------------------------

-- Why a conversation went back to the AI. Recorded on the conversation and
-- in the audit log, because "who let the AI answer this?" must have an
-- answer that does not depend on reading application logs.
CREATE TYPE ai_return_reason AS ENUM (
  'staff_handback',     -- a person clicked the button
  'staff_idle',         -- the auto-return window passed
  'staff_unavailable',  -- their session ended or they were deactivated
  'owner_override'      -- an owner forced it back
);

CREATE TYPE draft_state AS ENUM (
  'pending',      -- waiting for a human
  'approved',     -- sent as written
  'edited',       -- sent after a human changed it
  'rejected',     -- discarded with a reason
  'superseded'    -- a newer draft, or the customer wrote again
);

CREATE TYPE alert_kind AS ENUM (
  'waiting_too_long',   -- IN-04: the customer has had no reply
  'urgent',             -- the customer signalled urgency
  'angry',              -- negative sentiment
  'handover_requested', -- the customer asked for a human
  'staff_idle',         -- a held conversation is going unanswered
  'window_closing',     -- the 24-hour window is about to shut
  'returned_to_ai'      -- a takeover was released automatically
);

CREATE TYPE alert_state AS ENUM ('open', 'acknowledged', 'resolved');

-- --- Workspace inbox settings -----------------------------------------------

-- Per-business, because a clinic and a late-night salon do not agree on what
-- "too long" means. Validated in the application against a schema; the CHECK
-- here is the floor that stops a value that would disable the safety net.
ALTER TABLE workspace
  ADD COLUMN inbox_settings jsonb NOT NULL DEFAULT jsonb_build_object(
    'waitingAlertMinutes', 5,
    'staffIdleAlertMinutes', 5,
    'autoReturnToAi', true,
    'autoReturnMinutes', 15
  );

ALTER TABLE workspace
  ADD CONSTRAINT workspace_inbox_settings_shape CHECK (
    jsonb_typeof(inbox_settings) = 'object'
    AND (inbox_settings->>'waitingAlertMinutes')::int BETWEEN 1 AND 1440
    AND (inbox_settings->>'staffIdleAlertMinutes')::int BETWEEN 1 AND 1440
    AND jsonb_typeof(inbox_settings->'autoReturnToAi') = 'boolean'
    AND (inbox_settings->>'autoReturnMinutes')::int BETWEEN 2 AND 1440
    -- Returning before the alert has even been raised would hand the chat
    -- back without anyone having had the chance to pick it up.
    AND (inbox_settings->>'autoReturnMinutes')::int
        > (inbox_settings->>'staffIdleAlertMinutes')::int
  );

-- --- conversation -----------------------------------------------------------

ALTER TABLE conversation
  -- Last time the holding staff member did anything on this conversation:
  -- replied, noted, assigned. Idle is measured from here, not from the last
  -- message, so reading without answering does not count as attending.
  ADD COLUMN staff_last_activity_at timestamptz,
  -- Set when a takeover ends. Kept alongside taken_over_at so the inbox can
  -- show the full history of who held it and why it came back.
  ADD COLUMN returned_to_ai_at      timestamptz,
  ADD COLUMN return_reason          ai_return_reason,
  -- Counts how often this conversation has bounced between AI and staff. A
  -- high number is a signal for the pilot review, not an error.
  ADD COLUMN handover_count         integer NOT NULL DEFAULT 0
    CHECK (handover_count >= 0),
  -- Plain-language summary for the inbox (task 1.3.4). Written by the AI
  -- from 1.4 onward; until then the inbox composes it from the transcript.
  ADD COLUMN summary                text CHECK (summary IS NULL OR length(summary) <= 2000),
  ADD COLUMN summary_at             timestamptz,
  -- The customer is waiting if this is set: stamped when a customer message
  -- arrives, cleared when anything goes out. The alert sweep reads it, so it
  -- must not require scanning the message table.
  ADD COLUMN awaiting_reply_since   timestamptz;


-- --- Backfill and normalise --------------------------------------------------
--
-- conversation has FORCE row-level security, which applies to the table
-- owner as well, so a plain UPDATE here would touch nothing: the migrator
-- sets no app.workspace_id. Lifting FORCE for the length of the backfill is
-- the narrow, visible way to do a cross-tenant data fix. It is restored
-- immediately, in the same transaction, and app_enable_tenant_rls sets
-- exactly this flag, so the table ends as it started.
ALTER TABLE conversation NO FORCE ROW LEVEL SECURITY;

-- An existing taken-over conversation has been attended at least as
-- recently as its last message.
UPDATE conversation
   SET staff_last_activity_at = COALESCE(taken_over_at, last_message_at)
 WHERE taken_over_at IS NOT NULL;

-- Normalise before constraining. A conversation marked as held but with no
-- holder recorded cannot satisfy the rule below and cannot be repaired
-- automatically either; releasing it to the AI is the safe reading, because
-- the alternative is a customer nobody is answering.
UPDATE conversation
   SET state = 'ai_active',
       ai_enabled = true,
       taken_over_at = NULL,
       taken_over_by = NULL
 WHERE state = 'staff_handling'
   AND (taken_over_at IS NULL OR taken_over_by IS NULL);

UPDATE conversation
   SET state = 'staff_handling',
       ai_enabled = false
 WHERE taken_over_at IS NOT NULL
   AND taken_over_by IS NOT NULL
   AND state <> 'staff_handling';

UPDATE conversation
   SET ai_enabled = false
 WHERE state = 'staff_handling'
   AND ai_enabled;

ALTER TABLE conversation FORCE ROW LEVEL SECURITY;

-- A conversation held by staff must name who holds it, and one released to
-- the AI must not. The inbox decides what to show from these columns, so an
-- impossible combination would be shown as a contradiction.
ALTER TABLE conversation
  ADD CONSTRAINT conversation_takeover_shape CHECK (
    (state = 'staff_handling') = (taken_over_at IS NOT NULL)
    AND (taken_over_at IS NULL OR taken_over_by IS NOT NULL)
    AND (taken_over_at IS NULL OR ai_enabled = false)
  );

-- The sweep's working set: conversations a human is holding, oldest activity
-- first. Partial, because the overwhelming majority of rows are not held.
CREATE INDEX conversation_held_idx
  ON conversation (workspace_id, staff_last_activity_at)
  WHERE state = 'staff_handling';

-- The other sweep: customers waiting for any reply at all.
CREATE INDEX conversation_waiting_idx
  ON conversation (workspace_id, awaiting_reply_since)
  WHERE awaiting_reply_since IS NOT NULL;

-- ===========================================================================
-- IN-02, in the database.
--
-- The application checks `ai_enabled` inside the transaction that writes the
-- message. This trigger is the backstop: a job queued before the takeover,
-- replayed after it, would otherwise still write an AI reply into a
-- conversation a person is handling, and the customer would see the AI talk
-- over the human.
-- ===========================================================================
CREATE OR REPLACE FUNCTION app_enforce_ai_silence()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  ai_allowed boolean;
  conv_state conversation_state;
BEGIN
  IF NEW.direction <> 'outbound' OR NEW.kind <> 'ai_reply' THEN
    RETURN NEW;
  END IF;

  SELECT c.ai_enabled, c.state
    INTO ai_allowed, conv_state
    FROM conversation c
   WHERE c.id = NEW.conversation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'conversation % does not exist', NEW.conversation_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF ai_allowed IS NOT TRUE OR conv_state = 'staff_handling' THEN
    RAISE EXCEPTION
      'conversation % is held by a staff member; the AI may not reply (IN-02)',
      NEW.conversation_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER message_ai_silence
  BEFORE INSERT ON message
  FOR EACH ROW EXECUTE FUNCTION app_enforce_ai_silence();

-- ===========================================================================
-- draft_reply — a proposed answer waiting for a human (task 1.3.3).
--
-- Deliberately not a row in `message`. A draft is not a message: it may be
-- edited, rejected or abandoned, and `message` is append-only precisely so
-- that the transcript cannot be rewritten after the fact. Drafts live here
-- until a person approves one, at which point an ordinary outbound message
-- is written and this row records which message it became.
-- ===========================================================================
CREATE TABLE draft_reply (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  state            draft_state NOT NULL DEFAULT 'pending',
  body             text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  -- What the human actually sent, when they changed it. Keeping both is what
  -- makes "how often do staff rewrite the AI?" answerable in the pilot.
  edited_body      text CHECK (edited_body IS NULL OR length(edited_body) BETWEEN 1 AND 4000),
  -- AI-03: a draft shows its source and its confidence, or it is not shown.
  confidence       numeric(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  model_used       text CHECK (model_used IS NULL OR length(model_used) <= 120),
  source_chunk_ids uuid[] NOT NULL DEFAULT '{}',
  decided_by       uuid REFERENCES app_user(id) ON DELETE SET NULL,
  decided_at       timestamptz,
  reject_reason    text CHECK (reject_reason IS NULL OR length(reject_reason) <= 500),
  -- The message this draft became, once approved.
  message_id       uuid REFERENCES message(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT draft_decided_shape CHECK (
    (state = 'pending') = (decided_at IS NULL)
  ),
  CONSTRAINT draft_edited_shape CHECK (
    state <> 'edited' OR edited_body IS NOT NULL
  ),
  CONSTRAINT draft_sent_shape CHECK (
    state NOT IN ('approved', 'edited') OR message_id IS NOT NULL
  )
);

-- One pending draft per conversation. Two AI workers racing would otherwise
-- offer a staff member two answers to the same question and let them send
-- both.
CREATE UNIQUE INDEX draft_pending_per_conversation
  ON draft_reply (conversation_id)
  WHERE state = 'pending';

CREATE INDEX draft_queue_idx ON draft_reply (workspace_id, state, created_at);

CREATE TRIGGER draft_reply_updated_at BEFORE UPDATE ON draft_reply
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

SELECT app_enable_tenant_rls('draft_reply');

-- ===========================================================================
-- conversation_note — internal notes (task 1.3.4).
--
-- Append-only. A note is what one colleague told another about a customer;
-- being able to edit it after the fact would make it useless as a record and
-- dangerous in a dispute.
-- ===========================================================================
CREATE TABLE conversation_note (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  author_id       uuid REFERENCES app_user(id) ON DELETE SET NULL,
  body            text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX conversation_note_idx
  ON conversation_note (conversation_id, created_at DESC);

CREATE TRIGGER conversation_note_append_only
  BEFORE UPDATE OR DELETE ON conversation_note
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();

SELECT app_enable_tenant_rls('conversation_note');

-- ===========================================================================
-- conversation_alert — IN-04 staff alerts (task 1.3.5).
-- ===========================================================================
CREATE TABLE conversation_alert (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  kind            alert_kind NOT NULL,
  state           alert_state NOT NULL DEFAULT 'open',
  detail          text CHECK (detail IS NULL OR length(detail) <= 500),
  acknowledged_by uuid REFERENCES app_user(id) ON DELETE SET NULL,
  acknowledged_at timestamptz,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT alert_acknowledged_shape CHECK (
    (acknowledged_at IS NULL) = (acknowledged_by IS NULL)
  )
);

-- One open alert of a kind per conversation. The sweep runs every minute;
-- without this it would raise the same "waiting too long" alert sixty times
-- an hour and the alert list would be useless, which is how teams learn to
-- ignore alerts.
CREATE UNIQUE INDEX alert_open_per_kind
  ON conversation_alert (conversation_id, kind)
  WHERE state = 'open';

CREATE INDEX alert_inbox_idx
  ON conversation_alert (workspace_id, state, created_at DESC);

CREATE TRIGGER conversation_alert_updated_at BEFORE UPDATE ON conversation_alert
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

SELECT app_enable_tenant_rls('conversation_alert');

-- --- Privileges for the new tables ------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON draft_reply        TO influcon_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON conversation_note  TO influcon_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON conversation_alert TO influcon_app;
