-- ===========================================================================
-- 0007_widget_session_lookup.sql
--
-- A widget bearer token has to be resolved before we know which workspace it
-- belongs to — that is what resolving it is for. `widget_session` is behind
-- row-level security, so an unscoped lookup correctly returns nothing, and
-- every valid token was being rejected as unknown.
--
-- The fix is the same narrow hole used for channel routing, not a weakening
-- of the policy: one SECURITY DEFINER function, taking an exact token hash
-- and returning only the ids needed to scope the request.
--
-- Why this is safe to expose:
--
--   * it takes a 32-byte HMAC of the token, so it cannot be probed — an
--     attacker who could guess the input already holds a valid session;
--   * it returns ids and the session's origin, never message content;
--   * it filters expired and revoked sessions in the function, so a caller
--     cannot forget to;
--   * search_path is pinned, so the function cannot be made to read a
--     caller-supplied table of the same name.
-- ===========================================================================

CREATE OR REPLACE FUNCTION app_route_widget_session(p_token_hash bytea)
RETURNS TABLE (
  id              uuid,
  workspace_id    uuid,
  channel_id      uuid,
  contact_id      uuid,
  conversation_id uuid,
  origin          text,
  message_count   integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT s.id, s.workspace_id, s.channel_id, s.contact_id, s.conversation_id,
         s.origin, s.message_count
    FROM widget_session s
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
   LIMIT 1;
$$;

REVOKE EXECUTE ON FUNCTION app_route_widget_session(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_route_widget_session(bytea) TO influcon_app;
