import { sql } from 'drizzle-orm';
import {
  boolean,
  customType,
  index,
  integer,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { appUser, bytea, citext, workspace } from './identity.js';
import {
  agentMode,
  aiReturnReason,
  alertKind,
  alertState,
  channelStatus,
  channelType,
  conversationState,
  deliveryStatus,
  draftState,
  handoverReason,
  knowledgeKind,
  knowledgeStatus,
  qaRunState,
  qaVerdict,
  messageDirection,
  messageKind,
  templateCategory,
  templateStatus,
} from './enums.js';

/** pgvector column. Width must match the embedding model in use. */
const vector = (name: string, dimensions: number) =>
  customType<{ data: number[]; driverData: string }>({
    dataType: () => `vector(${dimensions})`,
    toDriver: (value: number[]) => `[${value.join(',')}]`,
  })(name);

const now = sql`now()`;

// ---------------------------------------------------------------------------
// agent
// ---------------------------------------------------------------------------
export const agent = pgTable(
  'agent',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tone: text('tone').notNull().default('professional, warm, concise'),
    systemRules: text('system_rules').notNull().default(''),
    languages: text('languages')
      .array()
      .notNull()
      .default(sql`ARRAY['en','hi','hi-en']`),
    confidenceLimit: numeric('confidence_limit', { precision: 4, scale: 3 })
      .notNull()
      .default('0.750'),
    mode: agentMode('mode').notNull().default('draft_only'),
    /** Null means "the platform default", so a changed default reaches it. */
    primaryModel: text('primary_model'),
    backupModel: text('backup_model'),
    maxReplyChars: integer('max_reply_chars').notNull().default(900),
    qaPassedAt: timestamp('qa_passed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [uniqueIndex('agent_one_per_workspace').on(table.workspaceId, table.name)],
);

// ---------------------------------------------------------------------------
// knowledge
// ---------------------------------------------------------------------------
export const knowledgeSource = pgTable(
  'knowledge_source',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agent.id, { onDelete: 'cascade' }),
    kind: knowledgeKind('kind').notNull(),
    title: text('title').notNull(),
    sourceUrl: text('source_url'),
    storageKey: text('storage_key'),
    checksum: bytea('checksum'),
    version: integer('version').notNull().default(1),
    status: knowledgeStatus('status').notNull().default('pending'),
    approvedBy: uuid('approved_by').references(() => appUser.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    /** Why extraction failed, shown to the owner rather than swallowed. */
    extractError: text('extract_error'),
    charCount: integer('char_count'),
    extractedAt: timestamp('extracted_at', { withTimezone: true }),
    rejectedBy: uuid('rejected_by').references(() => appUser.id, { onDelete: 'set null' }),
    rejectedAt: timestamp('rejected_at', { withTimezone: true }),
    rejectReason: text('reject_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    index('knowledge_source_agent_idx').on(table.workspaceId, table.agentId, table.status),
  ],
);

export const knowledgeChunk = pgTable(
  'knowledge_chunk',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => knowledgeSource.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    content: text('content').notNull(),
    locator: text('locator'),
    embedding: vector('embedding', 1536),
    tokenCount: integer('token_count'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('knowledge_chunk_ordinal').on(table.sourceId, table.ordinal),
    index('knowledge_chunk_source_idx').on(table.workspaceId, table.sourceId),
  ],
);

// ---------------------------------------------------------------------------
// channel
// ---------------------------------------------------------------------------
export const channel = pgTable(
  'channel',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    kind: channelType('kind').notNull(),
    externalAccountId: text('external_account_id').notNull(),
    displayName: text('display_name'),
    /** AES-256-GCM ciphertext. Never returned by any API response. */
    credentialsEnc: text('credentials_enc'),
    credentialsKeyId: text('credentials_key_id'),
    status: channelStatus('status').notNull().default('disconnected'),
    /** WhatsApp Business Account id; null for every other channel kind. */
    wabaId: text('waba_id'),
    /** Public site key for the widget snippet. Authorises nothing on its own. */
    widgetPublicKey: text('widget_public_key'),
    /** Exact origins allowed to open a widget session. No wildcards. */
    allowedOrigins: text('allowed_origins')
      .array()
      .notNull()
      .default(sql`'{}'`),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
    lastOutboundAt: timestamp('last_outbound_at', { withTimezone: true }),
    failureStreak: integer('failure_streak').notNull().default(0),
    lastError: text('last_error'),
    lastHealthyAt: timestamp('last_healthy_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('channel_account_globally_unique').on(table.kind, table.externalAccountId),
    uniqueIndex('channel_widget_public_key_unique').on(table.widgetPublicKey),
    index('channel_workspace_idx').on(table.workspaceId, table.kind, table.status),
  ],
);

// ---------------------------------------------------------------------------
// message_template — Meta-approved templates.
//
// Outside the 24-hour service window these are the only thing that may be
// sent, so `status` is load-bearing: the send path accepts 'approved' and
// nothing else.
// ---------------------------------------------------------------------------
export const messageTemplate = pgTable(
  'message_template',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    language: text('language').notNull(),
    category: templateCategory('category').notNull(),
    status: templateStatus('status').notNull().default('draft'),
    variableCount: smallint('variable_count').notNull().default(0),
    body: text('body').notNull(),
    externalId: text('external_id'),
    rejectionNote: text('rejection_note'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('message_template_unique').on(table.channelId, table.name, table.language),
    index('message_template_lookup_idx').on(table.workspaceId, table.channelId, table.status),
  ],
);

// ---------------------------------------------------------------------------
// contact
// ---------------------------------------------------------------------------
export const contact = pgTable(
  'contact',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    phone: text('phone'),
    /** HMAC(phone, pepper) — a blind index for equality lookups. */
    phoneIndex: bytea('phone_index'),
    email: citext('email'),
    /** Opaque reference for an anonymous website visitor (no phone, no email). */
    webRef: text('web_ref'),
    /**
     * Telegram's chat id, as text.
     *
     * A Telegram user rarely shares a phone number with a bot, so this is
     * how they are recognised when they write again. Text because the ids
     * are signed 64-bit and do not survive a JSON round trip as numbers.
     */
    telegramChatId: text('telegram_chat_id'),
    name: text('name'),
    language: text('language').notNull().default('en'),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`'{}'`),
    consentGivenAt: timestamp('consent_given_at', { withTimezone: true }),
    consentSource: text('consent_source'),
    optedOutAt: timestamp('opted_out_at', { withTimezone: true }),
    erasureDueAt: timestamp('erasure_due_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('contact_phone_per_workspace').on(table.workspaceId, table.phone),
    uniqueIndex('contact_email_per_workspace').on(table.workspaceId, table.email),
    index('contact_phone_index_idx').on(table.workspaceId, table.phoneIndex),
  ],
);

// ---------------------------------------------------------------------------
// conversation
// ---------------------------------------------------------------------------
export const conversation = pgTable(
  'conversation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contact.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'restrict' }),
    agentId: uuid('agent_id').references(() => agent.id, { onDelete: 'set null' }),
    state: conversationState('state').notNull().default('ai_active'),
    /** Re-read immediately before every outbound AI send. */
    aiEnabled: boolean('ai_enabled').notNull().default(true),
    assignedTo: uuid('assigned_to').references(() => appUser.id, { onDelete: 'set null' }),
    takenOverAt: timestamp('taken_over_at', { withTimezone: true }),
    takenOverBy: uuid('taken_over_by').references(() => appUser.id, { onDelete: 'set null' }),
    handoverReason: handoverReason('handover_reason'),
    lastCustomerMessageAt: timestamp('last_customer_message_at', { withTimezone: true }),
    /** Last time the holding staff member acted. Idle is measured from here. */
    staffLastActivityAt: timestamp('staff_last_activity_at', { withTimezone: true }),
    returnedToAiAt: timestamp('returned_to_ai_at', { withTimezone: true }),
    returnReason: aiReturnReason('return_reason'),
    handoverCount: integer('handover_count').notNull().default(0),
    summary: text('summary'),
    summaryAt: timestamp('summary_at', { withTimezone: true }),
    /** Set while a customer waits for any reply; cleared when one goes out. */
    awaitingReplySince: timestamp('awaiting_reply_since', { withTimezone: true }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('conversation_per_contact_channel').on(table.contactId, table.channelId),
    index('conversation_inbox_idx').on(table.workspaceId, table.state, table.lastMessageAt),
    index('conversation_assigned_idx').on(table.workspaceId, table.assignedTo, table.state),
  ],
);

// ---------------------------------------------------------------------------
// message
// ---------------------------------------------------------------------------
export const message = pgTable(
  'message',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    direction: messageDirection('direction').notNull(),
    kind: messageKind('kind').notNull(),
    externalId: text('external_id'),
    body: text('body'),
    mediaKey: text('media_key'),
    mediaMime: text('media_mime'),
    sourceChunkIds: uuid('source_chunk_ids')
      .array()
      .notNull()
      .default(sql`'{}'`),
    confidence: numeric('confidence', { precision: 4, scale: 3 }),
    modelUsed: text('model_used'),
    approvedBy: uuid('approved_by').references(() => appUser.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    templateId: uuid('template_id').references(() => messageTemplate.id, {
      onDelete: 'restrict',
    }),
    /** Caller-supplied key. Unique per workspace, so a retry sends once. */
    idempotencyKey: text('idempotency_key'),
    sendAttempts: integer('send_attempts').notNull().default(0),
    deliveryStatus: deliveryStatus('delivery_status').notNull().default('pending'),
    deliveryError: text('delivery_error'),
    failureCode: text('failure_code'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('message_external_unique').on(table.workspaceId, table.externalId),
    uniqueIndex('message_idempotency_unique').on(table.workspaceId, table.idempotencyKey),
    index('message_conversation_idx').on(table.conversationId, table.createdAt),
    index('message_workspace_time_idx').on(table.workspaceId, table.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// widget_session — an anonymous website visitor.
//
// The widget endpoint is public, so this record deliberately holds no raw
// visitor identifiers: the bearer token, the address and the user agent are
// all stored as keyed digests.
// ---------------------------------------------------------------------------
export const widgetSession = pgTable(
  'widget_session',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id').references(() => contact.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => conversation.id, {
      onDelete: 'set null',
    }),
    tokenHash: bytea('token_hash').notNull(),
    origin: text('origin').notNull(),
    ipHash: bytea('ip_hash'),
    userAgentHash: bytea('user_agent_hash'),
    messageCount: integer('message_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().default(now),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('widget_session_token_unique').on(table.tokenHash),
    index('widget_session_channel_idx').on(table.workspaceId, table.channelId, table.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// draft_reply — a proposed answer waiting for a human (task 1.3.3).
//
// Not a row in `message`: a draft can be edited, rejected or abandoned, and
// the transcript is append-only so it cannot be rewritten afterwards.
// ---------------------------------------------------------------------------
export const draftReply = pgTable(
  'draft_reply',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    state: draftState('state').notNull().default('pending'),
    body: text('body').notNull(),
    /** What the human actually sent, when they changed it. */
    editedBody: text('edited_body'),
    confidence: numeric('confidence', { precision: 4, scale: 3 }),
    modelUsed: text('model_used'),
    sourceChunkIds: uuid('source_chunk_ids')
      .array()
      .notNull()
      .default(sql`'{}'`),
    decidedBy: uuid('decided_by').references(() => appUser.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    rejectReason: text('reject_reason'),
    messageId: uuid('message_id').references(() => message.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('draft_pending_per_conversation').on(table.conversationId),
    index('draft_queue_idx').on(table.workspaceId, table.state, table.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// conversation_note — internal notes (task 1.3.4). Append-only.
// ---------------------------------------------------------------------------
export const conversationNote = pgTable(
  'conversation_note',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => appUser.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [index('conversation_note_idx').on(table.conversationId, table.createdAt)],
);

// ---------------------------------------------------------------------------
// conversation_alert — IN-04 staff alerts (task 1.3.5).
// ---------------------------------------------------------------------------
export const conversationAlert = pgTable(
  'conversation_alert',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversation.id, { onDelete: 'cascade' }),
    kind: alertKind('kind').notNull(),
    state: alertState('state').notNull().default('open'),
    detail: text('detail'),
    acknowledgedBy: uuid('acknowledged_by').references(() => appUser.id, {
      onDelete: 'set null',
    }),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('alert_open_per_kind').on(table.conversationId, table.kind),
    index('alert_inbox_idx').on(table.workspaceId, table.state, table.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// agent_qa_run and agent_qa_item — the 50-question test (1.4.7, AI-07)
//
// The gate on auto_send reads agent.qaPassedAt; these two tables are what
// makes a failed run useful. An owner needs to see which five answers were
// wrong, not a score.
// ---------------------------------------------------------------------------
export const agentQaRun = pgTable(
  'agent_qa_run',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agent.id, { onDelete: 'cascade' }),
    startedBy: uuid('started_by').references(() => appUser.id, { onDelete: 'set null' }),
    state: qaRunState('state').notNull().default('running'),
    /** Stored per run, so raising the bar later cannot fail a passed run. */
    requiredCount: integer('required_count').notNull().default(50),
    passMark: numeric('pass_mark', { precision: 4, scale: 3 }).notNull().default('0.900'),
    passed: boolean('passed'),
    notes: text('notes'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().default(now),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    index('agent_qa_run_agent_idx').on(table.workspaceId, table.agentId, table.startedAt),
  ],
);

export const agentQaItem = pgTable(
  'agent_qa_item',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentQaRun.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    question: text('question').notNull(),
    language: text('language').notNull().default('en'),
    answer: text('answer'),
    /** send, draft or handover — the decision is tested, not just the words. */
    decision: text('decision'),
    handoverReason: handoverReason('handover_reason'),
    confidence: numeric('confidence', { precision: 4, scale: 3 }),
    modelUsed: text('model_used'),
    sourceChunkIds: uuid('source_chunk_ids')
      .array()
      .notNull()
      .default(sql`'{}'`),
    verdict: qaVerdict('verdict').notNull().default('pending'),
    judgedBy: uuid('judged_by').references(() => appUser.id, { onDelete: 'set null' }),
    judgedAt: timestamp('judged_at', { withTimezone: true }),
    comment: text('comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('qa_item_unique_per_run').on(table.runId, table.ordinal),
    index('agent_qa_item_run_idx').on(table.workspaceId, table.runId, table.ordinal),
  ],
);

export type AgentQaRun = typeof agentQaRun.$inferSelect;
export type AgentQaItem = typeof agentQaItem.$inferSelect;
export type DraftReply = typeof draftReply.$inferSelect;
export type ConversationNote = typeof conversationNote.$inferSelect;
export type ConversationAlert = typeof conversationAlert.$inferSelect;
export type Agent = typeof agent.$inferSelect;
export type MessageTemplate = typeof messageTemplate.$inferSelect;
export type WidgetSession = typeof widgetSession.$inferSelect;
export type KnowledgeSource = typeof knowledgeSource.$inferSelect;
export type KnowledgeChunk = typeof knowledgeChunk.$inferSelect;
export type Channel = typeof channel.$inferSelect;
export type Contact = typeof contact.$inferSelect;
export type Conversation = typeof conversation.$inferSelect;
export type Message = typeof message.$inferSelect;
