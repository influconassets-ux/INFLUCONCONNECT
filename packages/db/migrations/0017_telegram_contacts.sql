-- ===========================================================================
-- 0017_telegram_contacts.sql
--
-- Gives a contact a Telegram identity (work package 1.2, third channel).
--
-- Every channel so far addresses a person differently. WhatsApp uses a phone
-- number, the website widget an opaque `web_ref` for a visitor who has given
-- nothing, and Telegram a numeric `chat_id` that the bot learns the first
-- time somebody writes to it. A Telegram user need not have a phone number
-- visible to the bot and usually does not, so `phone` cannot carry it.
--
-- A column rather than a generic `contact_identity` table, deliberately. The
-- general shape is the better one and belongs here eventually, with one row
-- per (contact, channel kind, external id). It is not being invented at the
-- same moment as the first channel that would use it, by one migration, on
-- the way to a demo. Three columns is the honest size of what is known now.
--
-- The chat id is text, not bigint. Telegram's ids are signed 64-bit and
-- already exceed what JSON parses exactly in a browser; every id in this
-- schema is text or uuid for the same reason, and arithmetic is never done
-- on them.
-- ===========================================================================

ALTER TABLE contact ADD COLUMN telegram_chat_id text;

-- One contact per chat, per workspace. The partial index matters: almost
-- every contact has no chat id, and a plain unique index would treat them
-- all as distinct NULLs while still being scanned on every lookup.
CREATE UNIQUE INDEX contact_telegram_chat_unique
  ON contact (workspace_id, telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

COMMENT ON COLUMN contact.telegram_chat_id IS
  'Telegram chat id, as text. Set only for contacts who arrived via Telegram.';

-- ---------------------------------------------------------------------------
-- The channel kind itself.
--
-- `telegram` was in `webhook_provider` from the start but never in
-- `channel_type`, so until now a Telegram channel row could not be written.
-- Adding a value to an enum is not transactional in older Postgres, hence
-- IF NOT EXISTS rather than a guard block.
-- ---------------------------------------------------------------------------

ALTER TYPE channel_type ADD VALUE IF NOT EXISTS 'telegram';
