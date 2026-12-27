-- ===========================================================================
-- 0020_revoke_grant_by_identity.sql
--
-- Fixing app_revoke_support_grant, which could never revoke anything.
--
-- The bug, and the reason it is worth a migration of its own rather than a
-- quiet edit: `app_user` is scoped to one workspace by design. An InfluCon
-- operator supporting three businesses holds three rows — that is what
-- makes revoking access to one leave the other two alone, and it is the
-- right model.
--
-- The consequence nobody had met yet is that a session carries the id of
-- the operator's row in *InfluCon's* workspace, while a support grant's
-- `granted_to` is the id of their row inside the *customer's* workspace.
-- Two different uuids for the same person. The function compared them, so
-- every revocation was refused with "that access is not yours to end",
-- which was both wrong and unactionable.
--
-- Identity across workspaces is the email address. That is already what
-- sign-in resolves, what `app_user_email_per_workspace` makes unique within
-- a workspace, and what links the rows the seed creates. There is no
-- platform-level person table, and inventing one here to fix a revoke
-- button would be the wrong order to build things in.
--
-- The scoping property is kept: a grant can be revoked only by the person
-- it was granted to. One compromised operator account still cannot close
-- another operator's audit window — it can only end its own access.
-- ===========================================================================

DROP FUNCTION IF EXISTS app_revoke_support_grant(uuid, uuid);

CREATE OR REPLACE FUNCTION app_revoke_support_grant(p_grant_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_email   citext;
  v_updated int;
BEGIN
  -- Who is asking, by the only identity that crosses workspaces.
  SELECT email INTO v_email FROM app_user WHERE id = p_user_id;

  IF v_email IS NULL THEN
    RETURN false;
  END IF;

  UPDATE support_grant g
     SET revoked_at = now()
    FROM app_user grantee
   WHERE g.id = p_grant_id
     AND grantee.id = g.granted_to
     AND grantee.email = v_email
     AND g.revoked_at IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION app_revoke_support_grant(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_revoke_support_grant(uuid, uuid) TO influcon_app;
