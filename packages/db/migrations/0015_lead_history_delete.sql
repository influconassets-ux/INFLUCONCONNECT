-- ===========================================================================
-- 0015_lead_history_delete.sql
--
-- Fixes a trigger shipped one migration ago, in 0014.
--
-- `lead_stage_change_append_only` raised on UPDATE *and* DELETE, for every
-- row, whatever the role. That makes the history genuinely immutable, which
-- was the intent, and also makes it impossible to delete:
--
--   * a lead, because lead_id cascades;
--   * a workspace, because workspace_id cascades;
--   * a contact who has exercised their right to erasure under the DPDP Act,
--     because that erasure walks the same cascade.
--
-- A row trigger fires on a cascaded delete exactly as it does on a direct
-- one, so the table could be written and never removed. The first test to
-- clean up after itself found it.
--
-- The fix separates the two goals, which were conflated:
--
--   * nobody rewrites history  -> trigger, on UPDATE, for every role,
--                                 including the migrator;
--   * the application does not delete history -> privilege. `influcon_app`
--     was granted only SELECT and INSERT in 0014, so a DELETE from the API
--     or the worker fails on permission before it reaches a trigger.
--
-- The migrator keeps DELETE, which is what erasure and workspace closure
-- run as. That is the correct line: the application can never remove a
-- record of a stage change, and a deliberate, audited erasure can.
--
-- Known and NOT changed here: `audit_log` in 0001 has the same trigger shape
-- and therefore the same property — a workspace with audit rows cannot be
-- deleted. That is arguably right for an audit log and arguably a bug for
-- workspace closure, and it is a deliberate decision rather than a typo, so
-- it is not quietly altered in a migration about leads. It needs its own
-- decision about whether closing a workspace keeps its audit trail.
-- ===========================================================================

DROP TRIGGER IF EXISTS lead_stage_change_append_only ON lead_stage_change;

-- 0014 defined its own copy of a function 0001 already had. One is enough;
-- the duplicate is dropped so a later reader does not have to work out
-- which of the two is authoritative.
DROP FUNCTION IF EXISTS app_lead_history_is_append_only();

CREATE TRIGGER lead_stage_change_no_rewrite
  BEFORE UPDATE ON lead_stage_change
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();

COMMENT ON TABLE lead_stage_change IS
  'Append-only pipeline history. UPDATE is refused by trigger for every role; '
  'DELETE is refused to influcon_app by privilege and permitted to the '
  'migrator so that erasure and workspace closure can cascade.';
