import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { userRole, webhookProvider, webhookState, workspaceStatus } from './enums.js';

/** `citext` — case-insensitive text, used for emails and slugs. */
export const citext = customType<{ data: string; driverData: string }>({
  dataType: () => 'citext',
});

/** `bytea` — raw bytes, used for hashes we never want to read back as text. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

const now = sql`now()`;

// ---------------------------------------------------------------------------
// workspace — the tenant root
// ---------------------------------------------------------------------------
export const workspace = pgTable('workspace', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: citext('slug').notNull().unique(),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  status: workspaceStatus('status').notNull().default('provisioning'),
  featureFlags: jsonb('feature_flags').notNull().default({}),
  quietHours: jsonb('quiet_hours').notNull().default({ start: '21:00', end: '09:00' }),
  /** Inbox timings: waiting alerts, staff-idle alerts and auto-return. */
  inboxSettings: jsonb('inbox_settings').notNull().default({
    waitingAlertMinutes: 5,
    staffIdleAlertMinutes: 5,
    autoReturnToAi: true,
    autoReturnMinutes: 15,
  }),
  retentionDays: integer('retention_days'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
});

// ---------------------------------------------------------------------------
// app_user
// ---------------------------------------------------------------------------
export const appUser = pgTable(
  'app_user',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    email: citext('email').notNull(),
    name: text('name').notNull(),
    role: userRole('role').notNull(),
    /** Argon2id encoded hash. Never selected into any response DTO. */
    passwordHash: text('password_hash'),
    /** AES-256-GCM ciphertext of the TOTP shared secret. */
    totpSecretEnc: text('totp_secret_enc'),
    totpEnabled: boolean('totp_enabled').notNull().default(false),
    recoveryCodes: text('recovery_codes')
      .array()
      .notNull()
      .default(sql`'{}'`),
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    uniqueIndex('app_user_email_per_workspace').on(table.workspaceId, table.email),
    index('app_user_workspace_role_idx').on(table.workspaceId, table.role),
  ],
);

// ---------------------------------------------------------------------------
// user_session — opaque, server-side, hash-stored
// ---------------------------------------------------------------------------
export const userSession = pgTable(
  'user_session',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => appUser.id, { onDelete: 'cascade' }),
    /** HMAC-SHA256(raw token, pepper). The raw token exists only in the cookie. */
    tokenHash: bytea('token_hash').notNull().unique(),
    mfaSatisfied: boolean('mfa_satisfied').notNull().default(false),
    ipHash: bytea('ip_hash'),
    userAgentHash: bytea('user_agent_hash'),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().default(now),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
  },
  (table) => [
    index('user_session_user_idx').on(table.workspaceId, table.userId),
    index('user_session_expiry_idx').on(table.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// support_grant — time-boxed, owner-granted InfluCon access
// ---------------------------------------------------------------------------
export const supportGrant = pgTable(
  'support_grant',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    grantedBy: uuid('granted_by')
      .notNull()
      .references(() => appUser.id, { onDelete: 'restrict' }),
    grantedTo: uuid('granted_to')
      .notNull()
      .references(() => appUser.id, { onDelete: 'cascade' }),
    reason: text('reason').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    index('support_grant_live_idx').on(table.workspaceId, table.grantedTo, table.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// audit_log — append-only
// ---------------------------------------------------------------------------
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id').references(() => appUser.id, { onDelete: 'set null' }),
    actorRole: userRole('actor_role'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    oldValue: jsonb('old_value'),
    newValue: jsonb('new_value'),
    requestId: uuid('request_id'),
    ipHash: bytea('ip_hash'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().default(now),
  },
  (table) => [
    index('audit_log_workspace_time_idx').on(table.workspaceId, table.occurredAt),
    index('audit_log_action_idx').on(table.workspaceId, table.action, table.occurredAt),
  ],
);

// ---------------------------------------------------------------------------
// webhook_event — the idempotency ledger. Not workspace-scoped by design.
// ---------------------------------------------------------------------------
export const webhookEvent = pgTable(
  'webhook_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: webhookProvider('provider').notNull(),
    externalId: text('external_id').notNull(),
    workspaceId: uuid('workspace_id').references(() => workspace.id, { onDelete: 'set null' }),
    state: webhookState('state').notNull().default('received'),
    payloadHash: bytea('payload_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().default(now),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('webhook_event_unique').on(table.provider, table.externalId),
    index('webhook_event_pending_idx').on(table.state, table.receivedAt),
  ],
);

export type Workspace = typeof workspace.$inferSelect;
export type AppUser = typeof appUser.$inferSelect;
export type UserSession = typeof userSession.$inferSelect;
export type SupportGrant = typeof supportGrant.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type WebhookEvent = typeof webhookEvent.$inferSelect;
