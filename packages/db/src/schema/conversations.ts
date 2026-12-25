import { sql } from 'drizzle-orm';
import {
  boolean,
  customType,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { appUser, bytea, citext, workspace } from './identity.js';
import {
  agentMode,
  channelStatus,
  channelType,
  conversationState,
  deliveryStatus,
  handoverReason,
  knowledgeKind,
  knowledgeStatus,
  messageDirection,
  messageKind,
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
    lastError: text('last_error'),
    lastHealthyAt: timestamp('last_healthy_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('channel_account_globally_unique').on(table.kind, table.externalAccountId),
    index('channel_workspace_idx').on(table.workspaceId, table.kind, table.status),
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
    deliveryStatus: deliveryStatus('delivery_status').notNull().default('pending'),
    deliveryError: text('delivery_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('message_external_unique').on(table.workspaceId, table.externalId),
    index('message_conversation_idx').on(table.conversationId, table.createdAt),
    index('message_workspace_time_idx').on(table.workspaceId, table.createdAt),
  ],
);

export type Agent = typeof agent.$inferSelect;
export type KnowledgeSource = typeof knowledgeSource.$inferSelect;
export type KnowledgeChunk = typeof knowledgeChunk.$inferSelect;
export type Channel = typeof channel.$inferSelect;
export type Contact = typeof contact.$inferSelect;
export type Conversation = typeof conversation.$inferSelect;
export type Message = typeof message.$inferSelect;
