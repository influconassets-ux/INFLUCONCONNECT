-- ===========================================================================
-- 0005_template_name_bound.sql
--
-- Fixes a latent error in 0003: the CHECK on message_template.name used
-- '^[a-z0-9_]{1,512}$'. PostgreSQL's regex engine caps a repetition count at
-- 255, so that expression is not merely too permissive — it fails to compile
-- at all, and every INSERT into the table raised "invalid repetition
-- count(s)" rather than being validated.
--
-- The bound is now 255, which is above Meta's own practical template-name
-- length and inside what the engine accepts.
-- ===========================================================================

ALTER TABLE message_template DROP CONSTRAINT message_template_name_check;

ALTER TABLE message_template
  ADD CONSTRAINT message_template_name_check CHECK (name ~ '^[a-z0-9_]{1,255}$');
