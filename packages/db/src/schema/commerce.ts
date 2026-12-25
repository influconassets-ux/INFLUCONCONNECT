import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  char,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { appUser, workspace } from './identity.js';
import { contact, conversation } from './conversations.js';
import { agent } from './conversations.js';
import {
  bookingStatus,
  followUpStatus,
  handoverReason,
  leadScore,
  leadStage,
  paymentStatus,
} from './enums.js';

/**
 * `tstzrange` — a half-open timestamp range.
 *
 * Carried as a string at the driver boundary (`["2026-01-01T10:00+05:30",
 * "2026-01-01T10:30+05:30")`) because the exclusion constraint that prevents
 * double booking lives in Postgres, and the range must reach it verbatim.
 */
const tstzrange = customType<{ data: string; driverData: string }>({
  dataType: () => 'tstzrange',
});

const now = sql`now()`;

// ---------------------------------------------------------------------------
// lead
// ---------------------------------------------------------------------------
export const lead = pgTable(
  'lead',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contact.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => conversation.id, {
      onDelete: 'set null',
    }),
    stage: leadStage('stage').notNull().default('new'),
    score: leadScore('score'),
    scoreReason: text('score_reason'),
    need: text('need'),
    source: text('source'),
    assignedTo: uuid('assigned_to').references(() => appUser.id, { onDelete: 'set null' }),
    // 0014. The evidence behind score_reason: see LeadSignal in @influcon/shared.
    signals: jsonb('signals')
      .notNull()
      .default(sql`'[]'::jsonb`),
    scoreWeight: integer('score_weight'),
    scoredAt: timestamp('scored_at', { withTimezone: true }),
    lostReason: text('lost_reason'),
    stageChangedAt: timestamp('stage_changed_at', { withTimezone: true }).notNull().default(now),
    capturedBy: uuid('captured_by').references(() => appUser.id, { onDelete: 'set null' }),
    capturedAutomatically: boolean('captured_automatically').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    index('lead_pipeline_idx').on(table.workspaceId, table.stage, table.updatedAt),
    index('lead_board_idx').on(table.workspaceId, table.stage, table.score, table.updatedAt),
  ],
);

// ---------------------------------------------------------------------------
// lead_stage_change (0014) — append-only. A trigger refuses UPDATE and
// DELETE, and the app role is granted neither, so this is insert and read.
// ---------------------------------------------------------------------------
export const leadStageChange = pgTable(
  'lead_stage_change',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => lead.id, { onDelete: 'cascade' }),
    fromStage: leadStage('from_stage'),
    toStage: leadStage('to_stage').notNull(),
    movedBy: uuid('moved_by').references(() => appUser.id, { onDelete: 'set null' }),
    reason: text('reason'),
    movedAt: timestamp('moved_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    index('lead_stage_change_lead_idx').on(table.leadId, table.movedAt),
    index('lead_stage_change_reporting_idx').on(table.workspaceId, table.toStage, table.movedAt),
  ],
);

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------
export const service = pgTable('service', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspace.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  durationMinutes: integer('duration_minutes').notNull(),
  /** Minor units (paise). bigint-as-string: money is never a float. */
  priceMinor: bigint('price_minor', { mode: 'bigint' }),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  advanceRequired: boolean('advance_required').notNull().default(false),
  advanceMinor: bigint('advance_minor', { mode: 'bigint' }),
  branch: text('branch'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
});

// ---------------------------------------------------------------------------
// staff_availability
// ---------------------------------------------------------------------------
export const staffAvailability = pgTable(
  'staff_availability',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    staffUserId: uuid('staff_user_id')
      .notNull()
      .references(() => appUser.id, { onDelete: 'cascade' }),
    weekday: smallint('weekday').notNull(),
    startsAt: time('starts_at').notNull(),
    endsAt: time('ends_at').notNull(),
    branch: text('branch'),
  },
  (table) => [
    index('staff_availability_lookup_idx').on(table.workspaceId, table.staffUserId, table.weekday),
  ],
);

// ---------------------------------------------------------------------------
// booking — overlap prevention lives in the exclusion constraint, not here
// ---------------------------------------------------------------------------
export const booking = pgTable(
  'booking',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    leadId: uuid('lead_id').references(() => lead.id, { onDelete: 'set null' }),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contact.id, { onDelete: 'cascade' }),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => service.id, { onDelete: 'restrict' }),
    staffUserId: uuid('staff_user_id')
      .notNull()
      .references(() => appUser.id, { onDelete: 'restrict' }),
    slot: tstzrange('slot').notNull(),
    status: bookingStatus('status').notNull().default('held'),
    holdExpiresAt: timestamp('hold_expires_at', { withTimezone: true }),
    externalCalendarId: text('external_calendar_id'),
    cancelledReason: text('cancelled_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    index('booking_calendar_idx').on(table.workspaceId, table.staffUserId),
    index('booking_hold_sweep_idx').on(table.holdExpiresAt),
  ],
);

// ---------------------------------------------------------------------------
// payment
// ---------------------------------------------------------------------------
export const payment = pgTable(
  'payment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    bookingId: uuid('booking_id').references(() => booking.id, { onDelete: 'set null' }),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contact.id, { onDelete: 'cascade' }),
    gateway: text('gateway').notNull().default('razorpay'),
    gatewayLinkId: text('gateway_link_id').notNull(),
    /** The verified webhook event that moved this to `paid`. Unique. */
    gatewayEventId: text('gateway_event_id'),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull().default('INR'),
    status: paymentStatus('status').notNull().default('link_created'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    linkExpiresAt: timestamp('link_expires_at', { withTimezone: true }),
    refundRequestedBy: uuid('refund_requested_by').references(() => appUser.id, {
      onDelete: 'set null',
    }),
    refundApprovedBy: uuid('refund_approved_by').references(() => appUser.id, {
      onDelete: 'set null',
    }),
    refundReason: text('refund_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('payment_link_unique').on(table.gateway, table.gatewayLinkId),
    uniqueIndex('payment_event_unique').on(table.gateway, table.gatewayEventId),
    index('payment_booking_idx').on(table.workspaceId, table.bookingId),
    index('payment_status_idx').on(table.workspaceId, table.status, table.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// follow_up
// ---------------------------------------------------------------------------
export const followUp = pgTable(
  'follow_up',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contact.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => conversation.id, {
      onDelete: 'cascade',
    }),
    templateKey: text('template_key'),
    attempt: smallint('attempt').notNull().default(1),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    status: followUpStatus('status').notNull().default('scheduled'),
    stopReason: text('stop_reason'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('follow_up_one_scheduled').on(table.conversationId, table.attempt),
    index('follow_up_due_idx').on(table.dueAt),
  ],
);

// ---------------------------------------------------------------------------
// unanswered_question
// ---------------------------------------------------------------------------
export const unansweredQuestion = pgTable(
  'unanswered_question',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agent.id, { onDelete: 'cascade' }),
    question: text('question').notNull(),
    /**
     * Lower-cased, punctuation stripped, spaces collapsed, written by the
     * application so the grouping rule lives in one tested place. The unique
     * index on it is what makes the increment safe under two workers.
     */
    normalised: text('normalised'),
    language: text('language').notNull().default('en'),
    reason: handoverReason('reason').notNull().default('no_source'),
    occurrences: integer('occurrences').notNull().default(1),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().default(now),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().default(now),
    conversationId: uuid('conversation_id'),
    sourceId: uuid('source_id'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by').references(() => appUser.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('unanswered_question_normalised_unique').on(table.workspaceId, table.normalised),
    index('unanswered_question_open_idx').on(table.workspaceId, table.occurrences),
  ],
);

export type Lead = typeof lead.$inferSelect;
export type LeadStageChange = typeof leadStageChange.$inferSelect;
export type Service = typeof service.$inferSelect;
export type StaffAvailability = typeof staffAvailability.$inferSelect;
export type Booking = typeof booking.$inferSelect;
export type Payment = typeof payment.$inferSelect;
export type FollowUp = typeof followUp.$inferSelect;
export type UnansweredQuestion = typeof unansweredQuestion.$inferSelect;
