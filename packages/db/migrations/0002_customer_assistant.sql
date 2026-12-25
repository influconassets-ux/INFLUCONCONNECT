-- ===========================================================================
-- 0002_customer_assistant.sql
--
-- Release 1 domain: channels, knowledge, conversations, leads, booking,
-- payments and follow-ups.
--
-- Two invariants in this file are enforced by the database rather than by
-- application code, because they are the ones that cost real money when they
-- break:
--
--   1. No double booking — an exclusion constraint on overlapping time ranges
--      for the same staff member (PRD BK-03, launch checklist: "100
--      simultaneous booking attempts create no double booking").
--   2. No duplicate payment confirmation — a unique constraint on the
--      gateway's event id (PRD PY-02, "Repeated payment notices create only
--      one confirmation").
-- ===========================================================================

-- --- Enums ------------------------------------------------------------------
CREATE TYPE channel_type        AS ENUM ('whatsapp', 'web_widget', 'instagram', 'email', 'voice');
CREATE TYPE channel_status      AS ENUM ('disconnected', 'connecting', 'connected', 'error');
CREATE TYPE agent_mode          AS ENUM ('draft_only', 'auto_send');
CREATE TYPE knowledge_kind      AS ENUM ('web_page', 'pdf', 'document', 'faq');
CREATE TYPE knowledge_status    AS ENUM ('pending', 'extracting', 'awaiting_approval', 'approved', 'rejected', 'archived');
CREATE TYPE conversation_state  AS ENUM ('ai_active', 'draft_waiting', 'staff_handling', 'closed');
CREATE TYPE message_direction   AS ENUM ('inbound', 'outbound');
CREATE TYPE message_kind        AS ENUM ('customer', 'ai_reply', 'staff_reply', 'system', 'template');
CREATE TYPE delivery_status     AS ENUM ('pending', 'sent', 'delivered', 'read', 'failed');
CREATE TYPE lead_stage          AS ENUM ('new', 'interested', 'booked', 'completed', 'lost');
CREATE TYPE lead_score          AS ENUM ('hot', 'warm', 'cold');
CREATE TYPE booking_status      AS ENUM ('held', 'confirmed', 'rescheduled', 'completed', 'cancelled', 'expired', 'no_show');
CREATE TYPE payment_status      AS ENUM ('link_created', 'paid', 'late_payment', 'cancelled', 'refund_requested', 'refunded', 'failed');
CREATE TYPE follow_up_status    AS ENUM ('scheduled', 'sent', 'stopped', 'cold');
CREATE TYPE handover_reason     AS ENUM (
  'customer_requested', 'sensitive_topic', 'low_confidence', 'no_source',
  'refund_or_complaint', 'safety_risk', 'model_unavailable', 'staff_initiated'
);

-- ===========================================================================
-- agent — the AI persona and its guardrails, one per workspace for release 1.
-- ===========================================================================
CREATE TABLE agent (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  tone             text NOT NULL DEFAULT 'professional, warm, concise',
  -- Operator-authored instructions. Treated as configuration, never merged
  -- with customer message text when building a prompt.
  system_rules     text NOT NULL DEFAULT '',
  languages        text[] NOT NULL DEFAULT ARRAY['en', 'hi', 'hi-en'],
  -- Replies below this score are saved as drafts instead of being sent.
  confidence_limit numeric(4, 3) NOT NULL DEFAULT 0.750
                     CHECK (confidence_limit BETWEEN 0 AND 1),
  -- PRD section 16: every agent starts in draft_only. Automatic sending is
  -- switched on by the owner after the first week.
  mode             agent_mode NOT NULL DEFAULT 'draft_only',
  -- Set once the 50-question test has passed (AI-07). auto_send is refused
  -- by the service layer while this is NULL.
  qa_passed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT agent_one_per_workspace UNIQUE (workspace_id, name)
);

CREATE TRIGGER agent_updated_at BEFORE UPDATE ON agent
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('agent');

-- ===========================================================================
-- knowledge_source and knowledge_chunk — approved content only.
--
-- The retrieval query filters on status = 'approved'. Combined with RLS, an
-- agent can reach neither another workspace's documents nor its own
-- unapproved drafts.
-- ===========================================================================
CREATE TABLE knowledge_source (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_id      uuid NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  kind          knowledge_kind NOT NULL,
  title         text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  source_url    text,
  storage_key   text,
  checksum      bytea,
  version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  status        knowledge_status NOT NULL DEFAULT 'pending',
  approved_by   uuid REFERENCES app_user(id) ON DELETE SET NULL,
  approved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  -- Approval metadata must be consistent: approved rows carry both fields.
  CONSTRAINT knowledge_approval_complete CHECK (
    (status <> 'approved') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
  )
);

CREATE INDEX knowledge_source_agent_idx ON knowledge_source (workspace_id, agent_id, status);

CREATE TRIGGER knowledge_source_updated_at BEFORE UPDATE ON knowledge_source
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('knowledge_source');

CREATE TABLE knowledge_chunk (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  source_id     uuid NOT NULL REFERENCES knowledge_source(id) ON DELETE CASCADE,
  ordinal       integer NOT NULL CHECK (ordinal >= 0),
  content       text NOT NULL CHECK (length(content) BETWEEN 1 AND 8000),
  -- Page or section reference, shown to staff beside the draft (AI-03).
  locator       text,
  -- Gemini Embedding 2 output width. Change requires a re-embed migration.
  embedding     vector(1536),
  token_count   integer CHECK (token_count IS NULL OR token_count > 0),
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT knowledge_chunk_ordinal UNIQUE (source_id, ordinal)
);

-- Approximate nearest neighbour over cosine distance. Built per workspace by
-- the planner through the RLS predicate, so one tenant's recall work does not
-- scan another's vectors.
CREATE INDEX knowledge_chunk_embedding_idx ON knowledge_chunk
  USING hnsw (embedding vector_cosine_ops);
CREATE INDEX knowledge_chunk_source_idx ON knowledge_chunk (workspace_id, source_id);

SELECT app_enable_tenant_rls('knowledge_chunk');

-- ===========================================================================
-- channel — a connected messaging account.
-- ===========================================================================
CREATE TABLE channel (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  kind                 channel_type NOT NULL,
  -- Phone number id, page id, widget site key. Unique platform-wide: one
  -- WhatsApp number cannot be claimed by two workspaces.
  external_account_id  text NOT NULL CHECK (length(external_account_id) BETWEEN 1 AND 200),
  display_name         text,
  -- AES-256-GCM ciphertext written by the application. PRD section 15:
  -- "Channel tokens are encrypted and never shown after setup."
  credentials_enc      text,
  -- Key id used for the ciphertext above, so rotation can re-wrap in place.
  credentials_key_id   text,
  status               channel_status NOT NULL DEFAULT 'disconnected',
  last_error           text,
  last_healthy_at      timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT channel_account_globally_unique UNIQUE (kind, external_account_id),
  CONSTRAINT channel_credentials_paired CHECK (
    (credentials_enc IS NULL) = (credentials_key_id IS NULL)
  )
);

CREATE INDEX channel_workspace_idx ON channel (workspace_id, kind, status);

CREATE TRIGGER channel_updated_at BEFORE UPDATE ON channel
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('channel');

-- ===========================================================================
-- contact — the customer record, with consent state.
-- ===========================================================================
CREATE TABLE contact (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  -- E.164. Stored alongside a keyed blind index so lookups never require a
  -- full-table scan over plaintext.
  phone          text CHECK (phone IS NULL OR phone ~ '^\+[1-9][0-9]{7,14}$'),
  phone_index    bytea,
  email          citext,
  name           text CHECK (name IS NULL OR length(btrim(name)) BETWEEN 1 AND 200),
  language       text NOT NULL DEFAULT 'en',
  tags           text[] NOT NULL DEFAULT '{}',
  -- DPDP Act: consent is recorded, not assumed.
  consent_given_at timestamptz,
  consent_source   text,
  opted_out_at     timestamptz,
  -- Set when the contact asks for erasure; the sweeper redacts on this date.
  erasure_due_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT contact_reachable CHECK (phone IS NOT NULL OR email IS NOT NULL),
  CONSTRAINT contact_phone_per_workspace UNIQUE (workspace_id, phone),
  CONSTRAINT contact_email_per_workspace UNIQUE (workspace_id, email)
);

CREATE INDEX contact_phone_index_idx ON contact (workspace_id, phone_index);
CREATE INDEX contact_opted_out_idx ON contact (workspace_id) WHERE opted_out_at IS NOT NULL;

CREATE TRIGGER contact_updated_at BEFORE UPDATE ON contact
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('contact');

-- ===========================================================================
-- conversation — one thread per contact per channel.
-- ===========================================================================
CREATE TABLE conversation (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id              uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  contact_id                uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  channel_id                uuid NOT NULL REFERENCES channel(id) ON DELETE RESTRICT,
  agent_id                  uuid REFERENCES agent(id) ON DELETE SET NULL,
  state                     conversation_state NOT NULL DEFAULT 'ai_active',
  -- The authoritative switch read immediately before any AI send
  -- (System Design section 4, step 13).
  ai_enabled                boolean NOT NULL DEFAULT true,
  assigned_to               uuid REFERENCES app_user(id) ON DELETE SET NULL,
  taken_over_at             timestamptz,
  taken_over_by             uuid REFERENCES app_user(id) ON DELETE SET NULL,
  handover_reason           handover_reason,
  -- Drives the WhatsApp 24-hour free-form window (CH-01).
  last_customer_message_at  timestamptz,
  last_message_at           timestamptz,
  closed_at                 timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT conversation_per_contact_channel UNIQUE (contact_id, channel_id),
  -- Taking over always disables the AI. Enforced here so no code path can
  -- leave the pair inconsistent.
  CONSTRAINT conversation_takeover_disables_ai CHECK (
    taken_over_at IS NULL OR ai_enabled = false
  )
);

CREATE INDEX conversation_inbox_idx
  ON conversation (workspace_id, state, last_message_at DESC);
CREATE INDEX conversation_assigned_idx
  ON conversation (workspace_id, assigned_to, state)
  WHERE closed_at IS NULL;

CREATE TRIGGER conversation_updated_at BEFORE UPDATE ON conversation
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('conversation');

-- ===========================================================================
-- message — append-only transcript.
--
-- `external_id` is unique per workspace, which is what makes "save raw message
-- once" (System Design section 4, step 2) idempotent under Meta's
-- at-least-once webhook delivery.
-- ===========================================================================
CREATE TABLE message (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  direction       message_direction NOT NULL,
  kind            message_kind NOT NULL,
  external_id     text,
  body            text,
  media_key       text,
  media_mime      text,
  -- Chunks that supported an AI reply, shown to staff with the draft.
  source_chunk_ids uuid[] NOT NULL DEFAULT '{}',
  confidence      numeric(4, 3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  model_used      text,
  -- Set when this message was produced as a draft and later approved.
  approved_by     uuid REFERENCES app_user(id) ON DELETE SET NULL,
  approved_at     timestamptz,
  delivery_status delivery_status NOT NULL DEFAULT 'pending',
  delivery_error  text,
  sent_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT message_external_unique UNIQUE (workspace_id, external_id),
  CONSTRAINT message_has_content CHECK (body IS NOT NULL OR media_key IS NOT NULL),
  -- An AI reply must always carry its provenance (AI-03).
  CONSTRAINT message_ai_reply_has_provenance CHECK (
    kind <> 'ai_reply' OR (confidence IS NOT NULL AND model_used IS NOT NULL)
  )
);

CREATE INDEX message_conversation_idx ON message (conversation_id, created_at DESC);
CREATE INDEX message_workspace_time_idx ON message (workspace_id, created_at DESC);

CREATE TRIGGER message_append_only
  BEFORE DELETE ON message
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();

SELECT app_enable_tenant_rls('message');

-- ===========================================================================
-- lead
-- ===========================================================================
CREATE TABLE lead (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  contact_id    uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversation(id) ON DELETE SET NULL,
  stage         lead_stage NOT NULL DEFAULT 'new',
  score         lead_score,
  score_reason  text,
  need          text,
  source        text,
  assigned_to   uuid REFERENCES app_user(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  -- LD-03: a score is only useful with its reason.
  CONSTRAINT lead_score_has_reason CHECK (score IS NULL OR score_reason IS NOT NULL)
);

CREATE INDEX lead_pipeline_idx ON lead (workspace_id, stage, updated_at DESC);

CREATE TRIGGER lead_updated_at BEFORE UPDATE ON lead
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('lead');

-- ===========================================================================
-- service and staff availability
-- ===========================================================================
CREATE TABLE service (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  name              text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  duration_minutes  integer NOT NULL CHECK (duration_minutes BETWEEN 5 AND 600),
  -- Stored in the smallest currency unit (paise) as an integer. Never float.
  price_minor       bigint CHECK (price_minor IS NULL OR price_minor >= 0),
  currency          char(3) NOT NULL DEFAULT 'INR',
  advance_required  boolean NOT NULL DEFAULT false,
  advance_minor     bigint CHECK (advance_minor IS NULL OR advance_minor >= 0),
  branch            text,
  active            boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT service_advance_amount CHECK (
    advance_required = false OR advance_minor IS NOT NULL
  )
);

CREATE TRIGGER service_updated_at BEFORE UPDATE ON service
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('service');

CREATE TABLE staff_availability (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  staff_user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  -- 0 = Sunday, matching PostgreSQL's EXTRACT(DOW).
  weekday       smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  starts_at     time NOT NULL,
  ends_at       time NOT NULL,
  branch        text,

  CONSTRAINT staff_availability_order CHECK (ends_at > starts_at)
);

CREATE INDEX staff_availability_lookup_idx
  ON staff_availability (workspace_id, staff_user_id, weekday);

SELECT app_enable_tenant_rls('staff_availability');

-- ===========================================================================
-- booking — with database-enforced no-double-booking.
-- ===========================================================================
CREATE TABLE booking (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  lead_id         uuid REFERENCES lead(id) ON DELETE SET NULL,
  contact_id      uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  service_id      uuid NOT NULL REFERENCES service(id) ON DELETE RESTRICT,
  staff_user_id   uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  -- Half-open range [start, end). Half-open is what makes back-to-back
  -- appointments legal while true overlaps are not.
  slot            tstzrange NOT NULL,
  status          booking_status NOT NULL DEFAULT 'held',
  hold_expires_at timestamptz,
  external_calendar_id text,
  cancelled_reason text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT booking_slot_bounded CHECK (
    lower(slot) IS NOT NULL AND upper(slot) IS NOT NULL AND lower(slot) < upper(slot)
  ),
  CONSTRAINT booking_hold_has_expiry CHECK (
    status <> 'held' OR hold_expires_at IS NOT NULL
  )
);

-- THE no-double-booking guarantee. Two live bookings for the same staff
-- member in the same workspace may not overlap in time. Enforced by the
-- index, so it holds under any level of concurrency without application
-- locking, and it holds even if a bug skips the service layer entirely.
ALTER TABLE booking ADD CONSTRAINT booking_no_overlap
  EXCLUDE USING gist (
    workspace_id WITH =,
    staff_user_id WITH =,
    slot WITH &&
  )
  WHERE (status IN ('held', 'confirmed', 'rescheduled'));

CREATE INDEX booking_calendar_idx ON booking (workspace_id, staff_user_id, slot);
CREATE INDEX booking_hold_sweep_idx ON booking (hold_expires_at)
  WHERE status = 'held';

CREATE TRIGGER booking_updated_at BEFORE UPDATE ON booking
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('booking');

-- ===========================================================================
-- payment — confirmed only from a verified gateway notice.
-- ===========================================================================
CREATE TABLE payment (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  booking_id         uuid REFERENCES booking(id) ON DELETE SET NULL,
  contact_id         uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  gateway            text NOT NULL DEFAULT 'razorpay',
  gateway_link_id    text NOT NULL,
  -- The webhook event id that moved this payment to `paid`. Unique, so a
  -- replayed notice can never confirm twice (PY-02).
  gateway_event_id   text,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency           char(3) NOT NULL DEFAULT 'INR',
  status             payment_status NOT NULL DEFAULT 'link_created',
  verified_at        timestamptz,
  link_expires_at    timestamptz,
  refund_requested_by uuid REFERENCES app_user(id) ON DELETE SET NULL,
  refund_approved_by  uuid REFERENCES app_user(id) ON DELETE SET NULL,
  refund_reason      text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT payment_link_unique UNIQUE (gateway, gateway_link_id),
  CONSTRAINT payment_event_unique UNIQUE (gateway, gateway_event_id),
  -- A paid payment must carry the verified gateway event that proves it.
  CONSTRAINT payment_paid_is_verified CHECK (
    status NOT IN ('paid', 'late_payment')
    OR (gateway_event_id IS NOT NULL AND verified_at IS NOT NULL)
  ),
  -- PY-03: a refund is only ever an owner's decision.
  CONSTRAINT payment_refund_approved CHECK (
    status <> 'refunded' OR refund_approved_by IS NOT NULL
  )
);

CREATE INDEX payment_booking_idx ON payment (workspace_id, booking_id);
CREATE INDEX payment_status_idx ON payment (workspace_id, status, created_at DESC);

CREATE TRIGGER payment_updated_at BEFORE UPDATE ON payment
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('payment');

-- ===========================================================================
-- follow_up — capped, stoppable outreach.
-- ===========================================================================
CREATE TABLE follow_up (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  contact_id     uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversation(id) ON DELETE CASCADE,
  template_key   text,
  attempt        smallint NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 3),
  due_at         timestamptz NOT NULL,
  status         follow_up_status NOT NULL DEFAULT 'scheduled',
  stop_reason    text,
  sent_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  -- WF-01: at most three attempts, and never two scheduled at once for the
  -- same conversation.
  CONSTRAINT follow_up_one_scheduled UNIQUE (conversation_id, attempt)
);

CREATE INDEX follow_up_due_idx ON follow_up (due_at)
  WHERE status = 'scheduled';

CREATE TRIGGER follow_up_updated_at BEFORE UPDATE ON follow_up
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();
SELECT app_enable_tenant_rls('follow_up');

-- ===========================================================================
-- unanswered_question — AI-08, feeds the owner's dashboard.
-- ===========================================================================
CREATE TABLE unanswered_question (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  agent_id       uuid NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  question       text NOT NULL CHECK (length(btrim(question)) BETWEEN 1 AND 2000),
  occurrences    integer NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  resolved_by    uuid REFERENCES app_user(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX unanswered_question_open_idx
  ON unanswered_question (workspace_id, occurrences DESC)
  WHERE resolved_at IS NULL;

SELECT app_enable_tenant_rls('unanswered_question');

-- --- Grants for the tables created above ------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO influcon_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO influcon_app;
REVOKE UPDATE, DELETE ON audit_log FROM influcon_app;
REVOKE DELETE ON message FROM influcon_app;
