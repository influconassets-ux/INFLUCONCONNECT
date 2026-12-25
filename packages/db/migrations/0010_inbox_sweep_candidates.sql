-- ===========================================================================
-- 0010_inbox_sweep_candidates.sql
--
-- The inbox sweep has to look across every tenant: it is one background
-- pass that releases idle takeovers and raises waiting alerts for all
-- workspaces. `conversation` is behind row-level security, so an ordinary
-- unscoped SELECT matches nothing and the sweep silently does nothing —
-- the same failure mode as the widget-session lookup in 0007 and the
-- session lookup in 0009.
--
-- Three times now. The rule, stated once: *no unscoped query can read a
-- tenant table.* Crossing that line is always a narrow SECURITY DEFINER
-- function, with a pinned search_path, revoked from PUBLIC, returning the
-- least it can.
--
-- What this one returns is deliberately thin: identifiers, timings, a
-- state and the workspace's inbox settings. No message body, no customer
-- name, no phone number. The sweep decides what to do from timings alone,
-- and then does every write inside a normal tenant-scoped transaction. So
-- the one place in the system that sees across tenants sees nothing worth
-- stealing.
-- ===========================================================================

CREATE OR REPLACE FUNCTION app_inbox_sweep_candidates(batch_size integer)
RETURNS TABLE (
  workspace_id            uuid,
  conversation_id         uuid,
  state                   conversation_state,
  handover_reason         handover_reason,
  staff_last_activity_at  timestamptz,
  awaiting_reply_since    timestamptz,
  inbox_settings          jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT c.workspace_id,
         c.id,
         c.state,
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
