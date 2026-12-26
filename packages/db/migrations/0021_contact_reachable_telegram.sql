-- contact_reachable predates Telegram.
--
-- It says a contact row is only worth keeping if there is some way to reach
-- the person: a phone number, an email address, or a web widget reference.
-- Migration 0017 added contact.telegram_chat_id and a unique index over it,
-- but left the constraint alone -- so a Telegram-only contact, which is
-- exactly what an inbound Telegram message produces, was rejected on insert
-- and every message from a real bot was dropped at the door.
--
-- A telegram_chat_id is a way to reach someone. It belongs in the list.

ALTER TABLE contact DROP CONSTRAINT IF EXISTS contact_reachable;

ALTER TABLE contact
  ADD CONSTRAINT contact_reachable CHECK (
    phone IS NOT NULL
    OR email IS NOT NULL
    OR web_ref IS NOT NULL
    OR telegram_chat_id IS NOT NULL
  );
