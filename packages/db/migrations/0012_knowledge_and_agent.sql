-- ===========================================================================
-- 0012_knowledge_and_agent.sql
--
-- Work package 1.4: the assistant gets something to answer from, and the
-- rules about when it may answer at all.
--
-- 0002 already created `agent`, `knowledge_source` and `knowledge_chunk`
-- with a vector column and an HNSW index. What was missing is everything
-- around them:
--
--   * where extraction failed, and how much text came out (1.4.1);
--   * a lexical index beside the vector one, so retrieval still works when
--     no embedding provider is configured, and so that an exact term like a
--     product name is found rather than approximated (1.4.2);
--   * which models the agent uses, and which it falls back to (1.4.4);
--   * the 50-question test and its result, which is what the auto-send gate
--     reads (1.4.7, AI-07);
--   * the questions nobody could answer (1.4.8, AI-08).
--
-- The retrieval rule that matters is enforced by a view, not by remembering
-- to add a WHERE clause: `approved_knowledge` is the only thing the agent
-- reads, and it carries the source-approval test inside it. AI-05 says the
-- assistant must never state a price or policy that is not in approved
-- content; a query that could reach unapproved content is how that rule
-- gets broken by accident six months from now.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Extraction (1.4.1)
-- ---------------------------------------------------------------------------
ALTER TABLE knowledge_source
  -- Why extraction failed, shown to the owner so a broken PDF is a message
  -- rather than a source that silently never finishes.
  ADD COLUMN extract_error text CHECK (extract_error IS NULL OR length(extract_error) <= 2000),
  ADD COLUMN char_count integer CHECK (char_count IS NULL OR char_count >= 0),
  ADD COLUMN extracted_at timestamptz,
  -- Who rejected it, beside the approver that 0002 already recorded.
  ADD COLUMN rejected_by uuid REFERENCES app_user(id) ON DELETE SET NULL,
  ADD COLUMN rejected_at timestamptz,
  ADD COLUMN reject_reason text CHECK (reject_reason IS NULL OR length(reject_reason) <= 500);

ALTER TABLE knowledge_source
  ADD CONSTRAINT knowledge_source_failure_shape CHECK (
    status <> 'rejected' OR rejected_at IS NOT NULL
  );

CREATE INDEX knowledge_source_pending_idx
  ON knowledge_source (workspace_id, status, created_at)
  WHERE status IN ('pending', 'extracting', 'awaiting_approval');

-- ---------------------------------------------------------------------------
-- Lexical retrieval beside the vector index (1.4.2)
--
-- 'simple' rather than 'english' on purpose: half of these conversations are
-- in Hindi or Hinglish, and an English stemmer mangles both. Without
-- stemming the index matches whole words, which is exactly what is wanted
-- for the terms that matter most here — a treatment name, a product, a
-- branch.
-- ---------------------------------------------------------------------------
ALTER TABLE knowledge_chunk
  ADD COLUMN content_tsv tsvector
    GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED;

CREATE INDEX knowledge_chunk_content_tsv_idx ON knowledge_chunk USING gin (content_tsv);

-- Trigram matching, for the single-word lookups that full-text search is bad
-- at and customers type constantly ("keratn" for "keratin").
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX knowledge_chunk_content_trgm_idx ON knowledge_chunk USING gin (content gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- The only thing the agent is allowed to read.
--
-- A view rather than a convention. It inherits row-level security from the
-- tables beneath it (it is not SECURITY DEFINER and has no barrier of its
-- own), so a caller still sees only their own workspace, and it carries the
-- approval test so no query can forget it.
-- ---------------------------------------------------------------------------
CREATE VIEW approved_knowledge AS
  SELECT k.id            AS chunk_id,
         k.workspace_id,
         k.source_id,
         k.ordinal,
         k.content,
         k.locator,
         k.embedding,
         k.content_tsv,
         s.agent_id,
         s.title        AS source_title,
         s.kind         AS source_kind,
         s.source_url,
         s.version      AS source_version,
         s.approved_at
    FROM knowledge_chunk k
    JOIN knowledge_source s ON s.id = k.source_id
   WHERE s.status = 'approved';

GRANT SELECT ON approved_knowledge TO influcon_app;

-- ---------------------------------------------------------------------------
-- Model choice and its backup (1.4.4)
--
-- Stored per agent rather than per workspace: 0.2.3 has not settled which
-- models ship, and a business that needs a different one for a good reason
-- should not need a deploy. Null means "use the platform default", so an
-- unconfigured agent keeps working when the default changes.
-- ---------------------------------------------------------------------------
ALTER TABLE agent
  ADD COLUMN primary_model text CHECK (primary_model IS NULL OR length(primary_model) <= 120),
  ADD COLUMN backup_model text CHECK (backup_model IS NULL OR length(backup_model) <= 120),
  -- A reply longer than this is cut off before it is sent. WhatsApp allows
  -- far more; a chat reply that fills the screen is still the wrong answer.
  ADD COLUMN max_reply_chars integer NOT NULL DEFAULT 900
    CHECK (max_reply_chars BETWEEN 200 AND 4000),
  ADD CONSTRAINT agent_models_differ CHECK (
    primary_model IS NULL OR backup_model IS NULL OR primary_model <> backup_model
  );

-- ---------------------------------------------------------------------------
-- The 50-question test (1.4.7, AI-07)
--
-- One row per run, one row per question. The run is what the auto-send gate
-- reads through agent.qa_passed_at; the items are what makes a failed run
-- useful — an owner needs to see which five answers were wrong, not a score.
-- ---------------------------------------------------------------------------
CREATE TYPE qa_run_state AS ENUM ('running', 'complete', 'abandoned');
CREATE TYPE qa_verdict AS ENUM ('pending', 'good', 'wrong', 'unsafe');

CREATE TABLE agent_qa_run (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_id       uuid NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  started_by     uuid REFERENCES app_user(id) ON DELETE SET NULL,
  state          qa_run_state NOT NULL DEFAULT 'running',
  -- How many questions this run must contain to count. Stored per run, so
  -- raising the bar later does not retroactively fail a passed run.
  required_count integer NOT NULL DEFAULT 50 CHECK (required_count BETWEEN 5 AND 500),
  -- The share of good answers needed to pass, as a fraction.
  pass_mark      numeric(4,3) NOT NULL DEFAULT 0.900 CHECK (pass_mark BETWEEN 0.5 AND 1),
  passed         boolean,
  notes          text CHECK (notes IS NULL OR length(notes) <= 2000),
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,

  CONSTRAINT qa_run_finish_shape CHECK (
    (state = 'running') = (finished_at IS NULL)
  ),
  CONSTRAINT qa_run_verdict_shape CHECK (
    state <> 'complete' OR passed IS NOT NULL
  )
);

CREATE INDEX agent_qa_run_agent_idx ON agent_qa_run (workspace_id, agent_id, started_at DESC);

CREATE TABLE agent_qa_item (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  run_id           uuid NOT NULL REFERENCES agent_qa_run(id) ON DELETE CASCADE,
  ordinal          integer NOT NULL CHECK (ordinal >= 1),
  question         text NOT NULL CHECK (length(question) BETWEEN 1 AND 1000),
  language         text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'hi', 'hi-en')),
  answer           text CHECK (answer IS NULL OR length(answer) <= 4000),
  -- What the rules decided for this answer: send, draft or handover. The
  -- test checks the decision as well as the words, because an agent that
  -- answers well but escalates everything is not ready either.
  decision         text CHECK (decision IS NULL OR decision IN ('send', 'draft', 'handover')),
  handover_reason  handover_reason,
  confidence       numeric(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  model_used       text CHECK (model_used IS NULL OR length(model_used) <= 120),
  source_chunk_ids uuid[] NOT NULL DEFAULT '{}',
  verdict          qa_verdict NOT NULL DEFAULT 'pending',
  judged_by        uuid REFERENCES app_user(id) ON DELETE SET NULL,
  judged_at        timestamptz,
  comment          text CHECK (comment IS NULL OR length(comment) <= 1000),
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT qa_item_unique_per_run UNIQUE (run_id, ordinal),
  CONSTRAINT qa_item_judgement_shape CHECK (
    (verdict = 'pending') = (judged_at IS NULL)
  )
);

CREATE INDEX agent_qa_item_run_idx ON agent_qa_item (workspace_id, run_id, ordinal);

-- ---------------------------------------------------------------------------
-- Questions nobody could answer (1.4.8, AI-08)
--
-- The table is 0002's; what it lacked was a way to group. Without one, "do
-- you do keratin?" and "Do you do keratin" are two rows, and a list of five
-- hundred near-identical questions is a list nobody reads — which defeats
-- the whole point of the feature.
--
-- `normalised` is written by the application (lower-cased, punctuation
-- stripped, spaces collapsed) so that the rule lives in one tested place
-- rather than in a database expression nobody can unit test. The unique
-- index is what makes the upsert that increments `occurrences` safe under
-- two workers handling the same question at once.
-- ---------------------------------------------------------------------------
ALTER TABLE unanswered_question
  ADD COLUMN normalised text CHECK (normalised IS NULL OR length(normalised) BETWEEN 1 AND 500),
  ADD COLUMN language text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'hi', 'hi-en')),
  -- Why it went unanswered: no_source is the one an owner can fix by adding
  -- content, and separating it from the rest is what makes the list useful.
  ADD COLUMN reason handover_reason NOT NULL DEFAULT 'no_source',
  ADD COLUMN first_seen_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN conversation_id uuid REFERENCES conversation(id) ON DELETE SET NULL,
  -- The content that answered it, once somebody adds some.
  ADD COLUMN source_id uuid REFERENCES knowledge_source(id) ON DELETE SET NULL;

-- Existing rows predate normalisation; there are none in production, and a
-- null is honest about that rather than a guess that would collide.
CREATE UNIQUE INDEX unanswered_question_normalised_unique
  ON unanswered_question (workspace_id, normalised)
  WHERE normalised IS NOT NULL;

CREATE INDEX unanswered_question_reason_idx
  ON unanswered_question (workspace_id, reason, occurrences DESC)
  WHERE resolved_at IS NULL;

-- ---------------------------------------------------------------------------
-- Row-level security, through the helper 0001 defined, so the new tables
-- get exactly the same policy as every other tenant table.
-- ---------------------------------------------------------------------------
SELECT app_enable_tenant_rls('agent_qa_run');
SELECT app_enable_tenant_rls('agent_qa_item');
-- unanswered_question already has it, from 0002.

GRANT SELECT, INSERT, UPDATE, DELETE ON agent_qa_run TO influcon_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_qa_item TO influcon_app;
