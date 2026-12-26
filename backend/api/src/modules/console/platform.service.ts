import { Injectable, Logger } from '@nestjs/common';

import { sql } from '@influcon/db';
import { validationFailed, type TenantContext } from '@influcon/shared';

import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { QueueService } from '../queue/queue.service';

/**
 * Platform operations (requirements IN-04 and the `platform:health`
 * permission the matrix has carried since day one).
 *
 * Read-only, with one exception, and the exception is the interesting part:
 * an operator can hand back support access early, and can do nothing else
 * here that touches an account.
 *
 * Everything this service returns is an aggregate. It will tell InfluCon
 * that a salon took 340 messages and that one of its channels is failing;
 * it will not tell them what any message said, who sent it, or from what
 * number. That is not a limit this service imposes out of caution — it is
 * the product's promise to the businesses paying for it, and the console is
 * where that promise is easiest to break by accident.
 */

export interface PlatformHealth {
  readonly workspacesActive: number;
  readonly workspacesSuspended: number;
  readonly channelsTotal: number;
  readonly channelsInError: number;
  readonly channelsDisconnected: number;
  readonly messages24h: number;
  readonly replies24h: number;
  readonly failedSends24h: number;
  readonly webhooksFailed24h: number;
  readonly conversationsWaiting: number;
  readonly oldestWaitMinutes: number;
  /** Per queue, from Redis. Absent when the queue server cannot be reached. */
  readonly queues: readonly QueueDepth[] | null;
}

export interface QueueDepth {
  readonly name: string;
  readonly waiting: number;
  readonly active: number;
  readonly delayed: number;
  readonly failed: number;
}

export interface UsageRow {
  readonly workspaceId: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly inbound: number;
  readonly aiReplies: number;
  readonly staffReplies: number;
  readonly modelCalls: number;
  readonly conversations: number;
  readonly activeChannels: number;
}

export interface SupportGrantRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly grantedByName: string;
  readonly grantedToId: string;
  readonly grantedToName: string;
  readonly reason: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
  readonly live: boolean;
}

@Injectable()
export class PlatformService {
  private readonly logger = new Logger(PlatformService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly queues: QueueService,
    private readonly audit: AuditService,
  ) {}

  /**
   * What is wrong right now, across every customer.
   *
   * Postgres answers most of it; queue depth comes from Redis, because that
   * is where it lives and a number invented from the database would be
   * worse than no number. If Redis cannot be reached, `queues` is null and
   * the screen says so rather than showing zeroes — a silent zero on a
   * health screen is the most dangerous number there is.
   */
  async health(): Promise<PlatformHealth> {
    const result = await this.db.system('platform health', async (tx) =>
      tx.execute<{
        workspaces_active: string;
        workspaces_suspended: string;
        channels_total: string;
        channels_in_error: string;
        channels_disconnected: string;
        messages_24h: string;
        replies_24h: string;
        failed_sends_24h: string;
        webhooks_failed_24h: string;
        conversations_waiting: string;
        oldest_wait_minutes: number;
      }>(sql`SELECT * FROM app_platform_health()`),
    );

    const row = result.rows[0];
    if (!row) throw validationFailed('Health could not be read');

    let queues: QueueDepth[] | null = null;
    try {
      queues = await this.queues.depths();
    } catch (error) {
      // Not fatal: the database half of this screen is still worth showing,
      // and an operator looking at it during a Redis outage is exactly who
      // needs the rest of it.
      this.logger.error({ err: error }, 'Could not read queue depths');
    }

    return {
      workspacesActive: Number(row.workspaces_active),
      workspacesSuspended: Number(row.workspaces_suspended),
      channelsTotal: Number(row.channels_total),
      channelsInError: Number(row.channels_in_error),
      channelsDisconnected: Number(row.channels_disconnected),
      messages24h: Number(row.messages_24h),
      replies24h: Number(row.replies_24h),
      failedSends24h: Number(row.failed_sends_24h),
      webhooksFailed24h: Number(row.webhooks_failed_24h),
      conversationsWaiting: Number(row.conversations_waiting),
      oldestWaitMinutes: Number(row.oldest_wait_minutes),
      queues,
    };
  }

  /**
   * Usage per customer over a window.
   *
   * The window is the caller's: a billing period belongs to whoever is
   * billing, and a function that quietly means "the last 30 days in UTC" is
   * what an invoice dispute is made of.
   */
  async usage(from: Date, to: Date): Promise<UsageRow[]> {
    const result = await this.db.system('platform usage', async (tx) =>
      tx.execute<{
        workspace_id: string;
        name: string;
        slug: string;
        status: string;
        inbound: string;
        ai_replies: string;
        staff_replies: string;
        model_calls: string;
        conversations: string;
        active_channels: string;
      }>(sql`SELECT * FROM app_usage_by_workspace(${from.toISOString()}, ${to.toISOString()})`),
    );

    return result.rows.map((row) => ({
      workspaceId: row.workspace_id,
      name: row.name,
      slug: row.slug,
      status: row.status,
      inbound: Number(row.inbound),
      aiReplies: Number(row.ai_replies),
      staffReplies: Number(row.staff_replies),
      modelCalls: Number(row.model_calls),
      conversations: Number(row.conversations),
      activeChannels: Number(row.active_channels),
    }));
  }

  /** Who can currently see inside whose account, and who could before. */
  async supportGrants(): Promise<SupportGrantRow[]> {
    const result = await this.db.system('support grant register', async (tx) =>
      tx.execute<{
        id: string;
        workspace_id: string;
        workspace_name: string;
        granted_by_name: string;
        granted_to_id: string;
        granted_to_name: string;
        reason: string;
        expires_at: string | Date;
        revoked_at: string | Date | null;
        created_at: string | Date;
        live: boolean;
      }>(sql`SELECT * FROM app_list_support_grants()`),
    );

    return result.rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      grantedByName: row.granted_by_name,
      grantedToId: row.granted_to_id,
      grantedToName: row.granted_to_name,
      reason: row.reason,
      expiresAt: asDate(row.expires_at) ?? new Date(),
      revokedAt: asDate(row.revoked_at),
      createdAt: asDate(row.created_at) ?? new Date(),
      live: row.live,
    }));
  }

  /**
   * Hand access back before it expires.
   *
   * Scoped in the database to the grant's own grantee, so an operator ends
   * their own access and nobody else's. There is no counterpart that
   * *creates* a grant, deliberately: a grant is the owner's to give.
   */
  async revokeGrant(ctx: TenantContext, grantId: string): Promise<void> {
    if (!ctx.userId) {
      throw validationFailed('Only a signed-in operator can hand back access');
    }

    const revoked = await this.db.system('revoke support grant', async (tx) => {
      const result = await tx.execute<{ app_revoke_support_grant: boolean }>(
        sql`SELECT app_revoke_support_grant(${grantId}::uuid, ${ctx.userId}::uuid)`,
      );
      return result.rows[0]?.app_revoke_support_grant === true;
    });

    if (!revoked) {
      // Covers all three: no such grant, somebody else's grant, already
      // revoked. None of them is worth distinguishing to the caller, and
      // distinguishing them would say whose grants exist.
      throw validationFailed('That access is not yours to end, or has already ended');
    }

    await this.db.tenant(async (tx) => {
      await this.audit.record(tx, ctx, {
        action: 'support.grant_revoked',
        targetType: 'support_grant',
        targetId: grantId,
      });
    });

    this.logger.log({ grantId }, 'Support access handed back early');
  }
}

/** Raw SQL hands back timestamps as strings, though the types say Date. */
function asDate(value: string | Date | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}
