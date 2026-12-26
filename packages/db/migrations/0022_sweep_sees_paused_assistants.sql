-- The sweep could not see a conversation the assistant had given up on.
--
-- When the assistant hands a conversation over -- it found no approved
-- content, or the reply quoted a figure nobody approved -- it sets
-- conversation.ai_enabled = false and raises an alert for a person.
--
-- It cannot also set state = 'staff_handling': conversation_takeover_shape
-- requires a named holder for that state, and a self-handover has none.
-- So the conversation sits in state 'ai_active' with the assistant off.
--
-- The sweep only ever looked at conversations a person was holding, and it
-- was not told ai_enabled at all. The result: if nobody picked the
-- conversation up, nothing switched the assistant back on, ever. A single
-- unanswerable question disabled the assistant for that customer
-- permanently, and the business had no way to see why.
--
-- Returning ai_enabled lets the sweep treat "handed over and unclaimed"
-- the same way it already treats "held by someone who went home": after
-- the workspace's return window, hand it back to the assistant -- unless
-- the reason was sensitive, which is never returned automatically.

-- The return type gains a column, so the old function must go first:
-- CREATE OR REPLACE cannot change the row type OUT parameters define.
DROP FUNCTION IF EXISTS app_inbox_sweep_candidates(integer);

CREATE FUNCTION app_inbox_sweep_candidates(batch_size integer)
RETURNS TABLE(
  workspace_id uuid,
  conversation_id uuid,
  state conversation_state,
  ai_enabled boolean,
  handover_reason handover_reason,
  staff_last_activity_at timestamptz,
  awaiting_reply_since timestamptz,
  inbox_settings jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT c.workspace_id,
         c.id,
         c.state,
         c.ai_enabled,
         c.handover_reason,
         c.staff_last_activity_at,
         c.awaiting_reply_since,
         w.inbox_settings
    FROM conversation c
    JOIN workspace w ON w.id = c.workspace_id
   WHERE c.awaiting_reply_since IS NOT NULL
     AND c.state <> 'closed'
     -- A suspended or closed workspace is not served. Sweeping it would
     -- let an assistant answer for a business that is no longer live.
     AND w.status = 'active'
   ORDER BY c.awaiting_reply_since
   LIMIT LEAST(GREATEST(batch_size, 1), 5000);
$$;

REVOKE ALL ON FUNCTION app_inbox_sweep_candidates(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_inbox_sweep_candidates(integer) TO influcon_app;
