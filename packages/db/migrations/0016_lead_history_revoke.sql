-- ===========================================================================
-- 0016_lead_history_revoke.sql
--
-- Makes true the thing 0015 said was already true.
--
-- 0014 wrote `GRANT SELECT, INSERT ON lead_stage_change TO influcon_app` and
-- 0015 built on it, explaining that the application cannot delete pipeline
-- history "by privilege". Both were wrong, and in the same way: 0001 ends
-- with
--
--     ALTER DEFAULT PRIVILEGES FOR ROLE influcon_migrator IN SCHEMA public
--       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO influcon_app;
--
-- so every table the migrator creates arrives with full DML already granted
-- to the application role. A later GRANT of a subset adds nothing and takes
-- nothing away. `influcon_app` could delete pipeline history from the moment
-- the table existed.
--
-- 0001 got this right for `audit_log`, three lines above that block:
--
--     REVOKE UPDATE, DELETE ON audit_log FROM influcon_app;
--
-- The GRANT is what reads like the safeguard; the REVOKE is the safeguard.
--
-- This is the fourth time in this project that a protection asserted in a
-- comment turned out not to exist, and the second in two migrations. The
-- running tally, for whoever reads this next:
--
--   0007  widget sessions    — failed closed
--   0009  sessions           — failed closed
--   0010  sweep              — failed closed
--   0013  approved_knowledge — failed OPEN (cross-tenant read)
--   0016  lead history       — failed OPEN (deletable by the app role)
--
-- Both open failures were found by a test that tried the thing the comment
-- forbade, and neither was found by reading the migration. Write the test
-- that attempts the forbidden operation as the app role, every time.
-- ===========================================================================

REVOKE UPDATE, DELETE ON lead_stage_change FROM influcon_app;

-- Belt and braces against a future `GRANT ... ON ALL TABLES`, which 0002 and
-- 0003 both ran and which would silently hand DELETE back. A table-level
-- REVOKE loses to a later blanket GRANT, so the trigger is widened to cover
-- DELETE as well — but only for the application's role, so that the cascade
-- behind a DPDP erasure, which runs as the migrator, still works. That is
-- the distinction 0015 was reaching for and could not express with a
-- privilege alone.
CREATE OR REPLACE FUNCTION app_forbid_app_role_mutation()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user = 'influcon_app' THEN
    RAISE EXCEPTION 'Table % is append-only; % is not permitted',
      TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END
$$;

COMMENT ON FUNCTION app_forbid_app_role_mutation() IS
  'Refuses a mutation made by influcon_app and allows the migrator through. '
  'For append-only tables that must still cascade on erasure.';

DROP TRIGGER IF EXISTS lead_stage_change_no_rewrite ON lead_stage_change;

-- UPDATE stays forbidden to everyone, migrator included: nothing legitimate
-- rewrites a stage change, and erasure deletes rather than edits.
CREATE TRIGGER lead_stage_change_no_rewrite
  BEFORE UPDATE ON lead_stage_change
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();

CREATE TRIGGER lead_stage_change_no_app_delete
  BEFORE DELETE ON lead_stage_change
  FOR EACH ROW EXECUTE FUNCTION app_forbid_app_role_mutation();
