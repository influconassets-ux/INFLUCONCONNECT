-- ===========================================================================
-- 0009_session_lookup.sql
--
-- Fixes a defect in the 1.1 foundation, found the first time an
-- authenticated HTTP request was made end to end (during 1.3).
--
-- `user_session` is behind row-level security, scoped by workspace_id. But
-- resolving a session is precisely how the application learns which
-- workspace to scope to, so the lookup necessarily runs before any scope
-- exists — and the policy therefore matched nothing. Every consequence of
-- that is silent:
--
--   * resolve()          -> no rows, so every signed-in request was rejected
--                           as unauthenticated. Nobody could use the product.
--   * touch()            -> sliding expiry never applied.
--   * revoke()           -> zero rows updated. "Sign this person out" did
--   * revokeAllForUser() -> nothing at all, and reported success.
--   * purgeExpired()     -> expired rows accumulated forever.
--
-- The last two are the serious ones: an owner removing a staff member, or a
-- password change after a compromise, appeared to revoke access and did
-- not. A control that reports success while doing nothing is worse than an
-- absent control, because nobody goes looking for it.
--
-- The fix is the pattern already used for webhook routing and widget
-- sessions in 1.2: a narrow SECURITY DEFINER function with a pinned
-- search_path, revoked from PUBLIC and granted only to the application
-- role. Each one takes an unguessable identifier, touches only the session
-- table, and returns only what the caller must have. None of them returns
-- customer data, and none takes a workspace id from the caller — the
-- workspace is an output of resolution, never an input.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Resolve a presented token.
--
-- Takes the HMAC of the token, never the token itself, so the plaintext
-- never reaches the database or its logs. Returns nothing for an unknown,
-- expired, revoked or deactivated session: the caller cannot distinguish
-- the cases, and neither can an attacker.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_resolve_session(token_hash_in bytea)
RETURNS TABLE (
  session_id          uuid,
  workspace_id        uuid,
  user_id             uuid,
  mfa_satisfied       boolean,
  absolute_expires_at timestamptz,
  role                user_role
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT s.id, s.workspace_id, s.user_id, s.mfa_satisfied, s.absolute_expires_at, u.role
    FROM user_session s
    JOIN app_user u ON u.id = s.user_id
   WHERE s.token_hash = token_hash_in
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
     AND s.absolute_expires_at > now()
     AND u.deactivated_at IS NULL
   LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- Sliding expiry, capped by the absolute ceiling.
--
-- The cap is applied inside the function rather than trusted from the
-- caller: a bug or a malicious caller passing a far-future timestamp must
-- not be able to extend a session beyond the window it was issued with.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_touch_session(session_id_in uuid, slide_to timestamptz)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  UPDATE user_session
     SET expires_at = LEAST(slide_to, absolute_expires_at)
   WHERE id = session_id_in
     AND revoked_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION app_mark_session_mfa(session_id_in uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  UPDATE user_session
     SET mfa_satisfied = true
   WHERE id = session_id_in
     AND revoked_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION app_revoke_session(session_id_in uuid, reason_in text)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH revoked AS (
    UPDATE user_session
       SET revoked_at = now(), revoked_reason = reason_in
     WHERE id = session_id_in
       AND revoked_at IS NULL
    RETURNING 1
  )
  SELECT count(*)::integer FROM revoked;
$$;

-- Every session a user holds. Called on password change, on 2FA reset, on
-- deactivation, and whenever an owner removes a staff member. This is the
-- one that has to work.
CREATE OR REPLACE FUNCTION app_revoke_user_sessions(user_id_in uuid, reason_in text)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH revoked AS (
    UPDATE user_session
       SET revoked_at = now(), revoked_reason = reason_in
     WHERE user_id = user_id_in
       AND revoked_at IS NULL
    RETURNING 1
  )
  SELECT count(*)::integer FROM revoked;
$$;

-- Housekeeping. The interval is fixed here rather than passed in, so a
-- caller cannot ask it to delete sessions that are still live.
CREATE OR REPLACE FUNCTION app_purge_expired_sessions()
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH purged AS (
    DELETE FROM user_session
     WHERE absolute_expires_at < now() - interval '7 days'
    RETURNING 1
  )
  SELECT count(*)::integer FROM purged;
$$;

-- --- Privileges --------------------------------------------------------------
-- Default-deny: a SECURITY DEFINER function executable by PUBLIC is a
-- privilege escalation waiting to be found.
REVOKE ALL ON FUNCTION app_resolve_session(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_touch_session(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_mark_session_mfa(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_revoke_session(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_revoke_user_sessions(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_purge_expired_sessions() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_resolve_session(bytea) TO influcon_app;
GRANT EXECUTE ON FUNCTION app_touch_session(uuid, timestamptz) TO influcon_app;
GRANT EXECUTE ON FUNCTION app_mark_session_mfa(uuid) TO influcon_app;
GRANT EXECUTE ON FUNCTION app_revoke_session(uuid, text) TO influcon_app;
GRANT EXECUTE ON FUNCTION app_revoke_user_sessions(uuid, text) TO influcon_app;
GRANT EXECUTE ON FUNCTION app_purge_expired_sessions() TO influcon_app;
