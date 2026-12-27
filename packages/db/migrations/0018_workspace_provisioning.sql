-- ===========================================================================
-- 0018_workspace_provisioning.sql
--
-- Letting InfluCon create a customer's workspace and its first owner.
--
-- Until now the only thing that could create a workspace was the development
-- seed, running as the migration role. That is fine for one demo database and
-- useless for a business: onboarding a paying client cannot require a
-- developer with a psql prompt.
--
-- Provisioning crosses the tenant line by definition. A session scoped to
-- workspace A must be able to create workspace B, and `workspace` carries
-- FORCE ROW LEVEL SECURITY with `WITH CHECK (id = app_current_workspace_id())`
-- — so the insert is refused even unscoped, which is exactly right and is why
-- a function is needed rather than a looser policy.
--
-- Fixed the way every other crossing is fixed here: narrow SECURITY DEFINER
-- functions with a pinned search_path, revoked from PUBLIC and granted only
-- to the application role. What keeps them safe is not secrecy but shape —
-- they do one thing, take no workspace id from the caller, and return
-- nothing about anybody's customers.
--
-- The authorisation decision is NOT here. `workspace:provision` is a
-- permission in the application's matrix, held by influcon_admin and nobody
-- else, and the guard runs before this function is ever called. Postgres
-- cannot see roles or support grants; putting half the rule here would mean
-- two copies of it, which is worse than one.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Create a workspace and its first owner, together or not at all.
--
-- One statement each, one transaction, so a half-provisioned business — a
-- workspace nobody can sign in to, or an owner with no workspace — cannot
-- exist. The password hash is computed by the application (Argon2id, with
-- the pepper) and passed in already hashed: this function never sees a
-- password and there is no plaintext anywhere in the database.
--
-- Returns the two ids and nothing else. The caller already knows the name
-- and email it just sent.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_provision_workspace(
  p_name                text,
  p_slug                text,
  p_owner_email         text,
  p_owner_name          text,
  p_owner_password_hash text
)
RETURNS TABLE (workspace_id uuid, owner_id uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_workspace_id uuid;
  v_owner_id     uuid;
BEGIN
  INSERT INTO workspace (name, slug, status)
  VALUES (btrim(p_name), lower(btrim(p_slug)), 'active')
  RETURNING id INTO v_workspace_id;

  INSERT INTO app_user (workspace_id, email, name, role, password_hash)
  VALUES (
    v_workspace_id,
    lower(btrim(p_owner_email)),
    btrim(p_owner_name),
    'owner',
    p_owner_password_hash
  )
  RETURNING id INTO v_owner_id;

  RETURN QUERY SELECT v_workspace_id, v_owner_id;
END;
$$;

REVOKE ALL ON FUNCTION app_provision_workspace(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_provision_workspace(text, text, text, text, text) TO influcon_app;

-- ---------------------------------------------------------------------------
-- The platform register: every workspace, with enough to tell whether it is
-- actually being used.
--
-- Deliberately counts and never content. An InfluCon operator may know that
-- a salon has 412 conversations; they may not read one without the owner's
-- live support grant, and nothing this function returns gets them closer to
-- doing so. No contact names, no message bodies, no channel credentials —
-- not even a channel's external account id.
--
-- The owner's email is included because it is the one field support actually
-- needs: it is who to contact, and it is already what InfluCon typed in to
-- create the workspace.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_list_workspaces()
RETURNS TABLE (
  id                 uuid,
  name               text,
  slug               text,
  status             workspace_status,
  owner_email        text,
  owner_name         text,
  user_count         bigint,
  channel_count      bigint,
  conversation_count bigint,
  last_message_at    timestamptz,
  created_at         timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT w.id,
         w.name,
         w.slug,
         w.status,
         owner.email::text,
         owner.name,
         (SELECT count(*) FROM app_user u
           WHERE u.workspace_id = w.id AND u.deactivated_at IS NULL),
         (SELECT count(*) FROM channel c WHERE c.workspace_id = w.id),
         (SELECT count(*) FROM conversation cv WHERE cv.workspace_id = w.id),
         (SELECT max(cv.last_message_at) FROM conversation cv WHERE cv.workspace_id = w.id),
         w.created_at
    FROM workspace w
    -- The first owner created, which is the account InfluCon handed over.
    LEFT JOIN LATERAL (
      SELECT u.email, u.name
        FROM app_user u
       WHERE u.workspace_id = w.id
         AND u.role = 'owner'
         AND u.deactivated_at IS NULL
       ORDER BY u.created_at
       LIMIT 1
    ) AS owner ON true
   ORDER BY w.created_at DESC;
$$;

REVOKE ALL ON FUNCTION app_list_workspaces() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_list_workspaces() TO influcon_app;

-- ---------------------------------------------------------------------------
-- Replace an owner's password.
--
-- The one support action that has to exist from day one: an owner who cannot
-- sign in cannot ask their own staff for help, and there is no password-reset
-- email in this system yet.
--
-- Narrow on purpose. It takes a workspace id and an email, touches exactly
-- one row, and only ever an `owner` row — an InfluCon operator cannot use it
-- to take over a staff account, and cannot use it at all against somebody
-- who is not already the owner. It returns whether a row changed, so the
-- caller can tell "no such owner" from "done" without a second query that
-- would leak which emails exist.
--
-- Every live session for that user is revoked in the same transaction.
-- Changing a password while the old session keeps working would mean the
-- person who prompted the reset is still signed in.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_reset_owner_password(
  p_workspace_id  uuid,
  p_owner_email   text,
  p_password_hash text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user_id uuid;
BEGIN
  UPDATE app_user
     SET password_hash      = p_password_hash,
         failed_login_count = 0,
         locked_until       = NULL
   WHERE workspace_id = p_workspace_id
     AND email        = lower(btrim(p_owner_email))
     AND role         = 'owner'
     AND deactivated_at IS NULL
  RETURNING id INTO v_user_id;

  IF v_user_id IS NULL THEN
    RETURN false;
  END IF;

  DELETE FROM user_session WHERE user_id = v_user_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION app_reset_owner_password(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_reset_owner_password(uuid, text, text) TO influcon_app;
