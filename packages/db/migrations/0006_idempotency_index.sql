-- ===========================================================================
-- 0006_idempotency_index.sql
--
-- Makes the outbound idempotency index usable by ON CONFLICT.
--
-- 0003 created it as a partial index (WHERE idempotency_key IS NOT NULL).
-- PostgreSQL will only match an ON CONFLICT target to a partial index when
-- the statement repeats the same predicate, so the obvious and correct-
-- looking "ON CONFLICT (workspace_id, idempotency_key) DO NOTHING" fails
-- outright with "no unique or exclusion constraint matching".
--
-- That is the whole point of the index — a replayed send must write nothing
-- rather than deliver a second copy to the customer — so it has to be the
-- form the send path can actually use.
--
-- A plain unique index is safe here: PostgreSQL treats NULLs as distinct, so
-- inbound messages, which carry no idempotency key, are unaffected and any
-- number of them may coexist.
-- ===========================================================================

DROP INDEX message_idempotency_unique;

CREATE UNIQUE INDEX message_idempotency_unique
  ON message (workspace_id, idempotency_key);
