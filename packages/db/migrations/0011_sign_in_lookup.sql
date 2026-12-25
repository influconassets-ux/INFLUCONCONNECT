-- ===========================================================================
-- 0011_sign_in_lookup.sql
--
-- The same defect as 0009, one table over, found the first time anybody
-- tried to sign in through the new dashboard.
--
-- Signing in starts from an email address and nothing else. Which workspace
-- that address belongs to is the *answer*, so there is no scope to read
-- under while the question is being asked — and `app_user` is behind
-- row-level security scoped by workspace_id. The unscoped lookup therefore
-- matched nothing and every sign-in was refused, with the correct password,
-- behind the deliberately vague "those details did not match an account".
--
-- The failed-attempt counter had the same problem and was worse: it
-- reported success while incrementing nothing, so the account lockout
-- existed on paper only and a password could have been guessed without
-- limit (the Redis rate limiter was the only brake, and it fails open by
-- design).
--
-- Fixed the way every other crossing of the tenant line is fixed: two
-- narrow SECURITY DEFINER functions with a pinned search_path, revoked from
-- PUBLIC and granted only to the application role. Neither takes a
-- workspace id — the workspace is an output of authentication, never an
-- input — and neither returns anything beyond what authenticating needs.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Find the one account an email address can sign in as.
--
-- Returns the password hash, which is the reason this function is as narrow
-- as it is: no name, no role, no contact details beyond what the dashboard
-- must render on the first frame, and nothing at all about the workspace
-- except whether it is active. Deactivated users return no row, so a
-- removed employee is indistinguishable from an unknown address.
--
-- Emails are `citext`, so the comparison is case-insensitive here as it is
-- in the unique index; the caller lower-cases as well, and neither relies
-- on the other.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_find_user_for_sign_in(email_in text)
RETURNS TABLE (
  user_id            uuid,
  workspace_id       uuid,
  name               text,
  role               user_role,
  password_hash      text,
  totp_enabled       boolean,
  locked_until       timestamptz,
  workspace_active   boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id,
         u.workspace_id,
         u.name,
         u.role,
         u.password_hash,
         u.totp_enabled,
         u.locked_until,
         (w.status = 'active') AS workspace_active
    FROM app_user u
    JOIN workspace w ON w.id = u.workspace_id
   WHERE u.email = email_in::citext
     AND u.deactivated_at IS NULL
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION app_find_user_for_sign_in(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_find_user_for_sign_in(text) TO influcon_app;

-- ---------------------------------------------------------------------------
-- Count a failed attempt, and lock the account once there have been enough.
--
-- The threshold and the lock length are passed in rather than written here,
-- so the policy stays in one place in the application and this function
-- stays a mechanism. The new count is returned so the caller can log it;
-- it is never sent to the client, because telling someone how many attempts
-- remain tells an attacker the same thing.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_record_sign_in_failure(
  user_id_in       uuid,
  lock_after_in    integer,
  lock_minutes_in  integer
)
RETURNS integer
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  UPDATE app_user
     SET failed_login_count = failed_login_count + 1,
         locked_until = CASE
           WHEN failed_login_count + 1 >= GREATEST(lock_after_in, 1)
           THEN now() + make_interval(mins => GREATEST(LEAST(lock_minutes_in, 1440), 1))
           ELSE locked_until
         END,
         updated_at = now()
   WHERE id = user_id_in
     AND deactivated_at IS NULL
  RETURNING failed_login_count;
$$;

REVOKE ALL ON FUNCTION app_record_sign_in_failure(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_record_sign_in_failure(uuid, integer, integer) TO influcon_app;
