-- ===========================================================================
-- 0004_widget_contacts.sql
--
-- Work package 1.2, task 1.2.4: a website visitor is a contact with no phone
-- number and no email address.
--
-- `contact_reachable` was written for messaging channels, where a contact is
-- by definition an address we can write to. A website visitor is reachable
-- only through their open widget session, which is real but temporary, so
-- the constraint as written refuses to store them.
--
-- The fix keeps the invariant rather than dropping it: a contact must still
-- carry at least one way of being identified. `web_ref` is that way for an
-- anonymous visitor — an opaque, workspace-unique reference, never shown to
-- the visitor and never derived from anything about them.
--
-- Loosening this to "no identifier at all" would have been the easy change
-- and the wrong one: it would let a bug create unbounded empty contacts that
-- staff then see in the inbox with nothing to merge or act on.
-- ===========================================================================

ALTER TABLE contact
  ADD COLUMN web_ref text CHECK (web_ref IS NULL OR web_ref ~ '^web_[A-Za-z0-9_-]{16,64}$');

CREATE UNIQUE INDEX contact_web_ref_per_workspace
  ON contact (workspace_id, web_ref)
  WHERE web_ref IS NOT NULL;

ALTER TABLE contact DROP CONSTRAINT contact_reachable;

ALTER TABLE contact
  ADD CONSTRAINT contact_reachable CHECK (
    phone IS NOT NULL OR email IS NOT NULL OR web_ref IS NOT NULL
  );
