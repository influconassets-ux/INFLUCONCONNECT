-- ===========================================================================
-- 0014_leads.sql
--
-- Work package 1.5: the conversations that are worth money become records
-- somebody can work.
--
-- 0002 already created `lead` with the five stages, the three scores, a
-- `score_reason` and the check that a score cannot be stored without one.
-- What was missing is everything that makes it survive contact with a real
-- pipeline:
--
--   * one lead per conversation, enforced in the database rather than
--     remembered by the capture code (1.5.1). Capture runs from a queue, and
--     a queue is at-least-once; without this a retried job quietly puts the
--     same customer on the board twice.
--   * the stage history (1.5.2). A board that only stores the current column
--     can answer "where is this lead" and nothing else. It cannot answer how
--     long a booking took, which is the first thing an owner asks and the
--     figure the reports in 1.8.1 are built from.
--   * why a lead was lost, which is the only field in the whole pipeline
--     that teaches the business anything.
--   * the signals behind a score (1.5.3, LD-03). `score_reason` holds the
--     sentence; this holds the evidence, so the sentence can be checked
--     against the conversation instead of believed.
--
-- Scoring is recomputed, never accumulated. Every score is a fresh read of
-- the conversation, so a bug in the rules is fixed by shipping the fix, not
-- by migrating every row the old rules touched.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Lead capture (1.5.1, LD-01)
-- ---------------------------------------------------------------------------
ALTER TABLE lead
  -- Why this conversation became a lead, in the customer's own words. The
  -- `need` column from 0002 holds the ask; this holds the evidence for it.
  ADD COLUMN signals jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The weight the rules added up to. Kept so a score can be re-derived and
  -- compared without replaying the whole conversation.
  ADD COLUMN score_weight integer,
  ADD COLUMN scored_at timestamptz,
  -- Required before a lead may be marked lost. The rule lives in
  -- reviewStageMove(); this is the constraint that makes it true.
  ADD COLUMN lost_reason text CHECK (
    lost_reason IS NULL OR length(btrim(lost_reason)) BETWEEN 1 AND 500
  ),
  ADD COLUMN stage_changed_at timestamptz NOT NULL DEFAULT now(),
  -- Null for a lead a staff member typed in by hand, which is the honest
  -- answer: nothing in a conversation produced it.
  ADD COLUMN captured_by uuid REFERENCES app_user(id) ON DELETE SET NULL,
  ADD COLUMN captured_automatically boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT lead_signals_is_array CHECK (jsonb_typeof(signals) = 'array'),
  -- A lost lead says why. Enforced in both directions: a reason on a lead
  -- that is not lost is stale data that will be shown to somebody as if it
  -- were current.
  ADD CONSTRAINT lead_lost_has_reason CHECK (
    (stage = 'lost') = (lost_reason IS NOT NULL)
  ),
  -- LD-03 again, from the other side: a weight without a score, or a score
  -- without the time it was taken, is half a record.
  ADD CONSTRAINT lead_score_shape CHECK (
    (score IS NULL) = (scored_at IS NULL)
    AND (score IS NULL OR score_weight IS NOT NULL)
  ),
  -- A lead that captured itself has no author; one a person created has one.
  ADD CONSTRAINT lead_capture_shape CHECK (
    captured_automatically = false OR captured_by IS NULL
  );

-- One open lead per conversation.
--
-- Partial, not total: a customer who booked in March and comes back in
-- September is a second lead on the same conversation, and collapsing those
-- into one row would lose the first sale from the reports. 'completed' and
-- 'lost' are both out of the way, so a new ask can start a new lead.
--
-- Note for whoever writes the capture query: this is an INDEX, not a
-- CONSTRAINT. `ON CONFLICT ON CONSTRAINT lead_open_per_conversation` will
-- fail at run time with "constraint does not exist" — the same bug that bit
-- alert_open_per_kind and draft_pending_per_conversation in 1.4. Use
-- `ON CONFLICT (conversation_id) WHERE stage NOT IN ('completed','lost')`.
CREATE UNIQUE INDEX lead_open_per_conversation
  ON lead (conversation_id)
  WHERE conversation_id IS NOT NULL AND stage NOT IN ('completed', 'lost');

-- The board reads this: one workspace, one column, freshest first.
CREATE INDEX lead_board_idx
  ON lead (workspace_id, stage, score, updated_at DESC);

-- "Who is sitting on hot leads" — the owner's question, and 1.8.1's.
CREATE INDEX lead_assigned_idx
  ON lead (workspace_id, assigned_to, stage)
  WHERE stage NOT IN ('completed', 'lost');

-- ---------------------------------------------------------------------------
-- Stage history (1.5.2, LD-02)
-- ---------------------------------------------------------------------------
CREATE TABLE lead_stage_change (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  lead_id      uuid NOT NULL REFERENCES lead(id) ON DELETE CASCADE,
  -- Null on the row that records the lead arriving: it came from nowhere.
  from_stage   lead_stage,
  to_stage     lead_stage NOT NULL,
  -- Null when the move was made by a rule rather than a person, which is
  -- what 'completed' looks like when a booking is paid for in 1.6.
  moved_by     uuid REFERENCES app_user(id) ON DELETE SET NULL,
  reason       text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  moved_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT lead_stage_change_moves CHECK (from_stage IS NULL OR from_stage <> to_stage)
);

CREATE INDEX lead_stage_change_lead_idx
  ON lead_stage_change (lead_id, moved_at DESC);

-- How long each stage took, per workspace. The reports read this.
CREATE INDEX lead_stage_change_reporting_idx
  ON lead_stage_change (workspace_id, to_stage, moved_at DESC);

-- ---------------------------------------------------------------------------
-- The history is append-only.
--
-- Same reasoning as the audit log in 0001. A pipeline history that can be
-- edited after the fact cannot be used to answer "how long did this take",
-- because the answer depends on who last disagreed with it. The app role is
-- granted INSERT and SELECT and nothing else, and the trigger is there so
-- that a future GRANT written in a hurry cannot quietly undo it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_lead_history_is_append_only()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'lead_stage_change is append-only (attempted %)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER lead_stage_change_append_only
  BEFORE UPDATE OR DELETE ON lead_stage_change
  FOR EACH ROW EXECUTE FUNCTION app_lead_history_is_append_only();

-- ---------------------------------------------------------------------------
-- Row-level security, through the helper 0001 defined.
-- ---------------------------------------------------------------------------
SELECT app_enable_tenant_rls('lead_stage_change');
-- `lead` already has it, from 0002.

GRANT SELECT, INSERT ON lead_stage_change TO influcon_app;
