import { Injectable, Logger } from '@nestjs/common';

import { schema, sql } from '@influcon/db';
import type { TenantContext } from '@influcon/shared';
import { and, eq } from 'drizzle-orm';

import { DatabaseService } from '../database/database.service';
import { currentRequestId } from '../../common/request-context';

/**
 * Run a provider's event at most once, and find the workspace it belongs to.
 *
 * Every webhook this product accepts needs the same two things before it can
 * touch a row: proof that this exact event has not already been handled, and
 * a workspace to handle it as. `MetaWebhookController` grew both as private
 * methods first; this is the same logic, lifted so a second channel does not
 * arrive with a second copy of it.
 *
 * Meta's controller has not been moved onto this yet, deliberately. It is a
 * tested path carrying live WhatsApp traffic, and rewriting it in the same
 * change that introduces Telegram would put both at risk for no gain. The
 * two are line-for-line the same and should converge once Telegram has run
 * in anger.
 */

export type LedgerProvider = 'meta' | 'telegram' | 'razorpay' | 'widget';

export interface RoutedWork {
  (ctx: TenantContext, channelId: string): Promise<void>;
}

@Injectable()
export class WebhookLedgerService {
  private readonly logger = new Logger(WebhookLedgerService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Claim the event, route it to a workspace, and run `work` inside it.
   *
   * The ledger insert is the lock. A unique constraint on
   * (provider, external_id) means a concurrent redelivery inserts nothing
   * and does no work, and the row is committed before the work begins, so
   * two deliveries racing cannot both proceed.
   */
  async handleOnce(input: {
    readonly provider: LedgerProvider;
    readonly externalId: string;
    readonly payloadHash: Buffer;
    /** The channel kind to route by, e.g. 'telegram'. */
    readonly channelKind: string;
    /** The channel's external account id: our bot id, our number id. */
    readonly channelExternalId: string;
    readonly work: RoutedWork;
  }): Promise<void> {
    const requestId = currentRequestId();

    const claimed = await this.db.system('webhook idempotency ledger', async (tx) => {
      const inserted = await tx
        .insert(schema.webhookEvent)
        .values({
          provider: input.provider,
          externalId: input.externalId,
          payloadHash: input.payloadHash,
        })
        .onConflictDoNothing({
          target: [schema.webhookEvent.provider, schema.webhookEvent.externalId],
        })
        .returning({ id: schema.webhookEvent.id });

      return inserted[0]?.id ?? null;
    });

    if (!claimed) {
      this.logger.debug({ externalId: input.externalId }, 'Replayed webhook ignored');
      return;
    }

    // Routing is the only way across the RLS line, and it returns nothing
    // but the ids needed to scope the work that follows.
    const route = await this.db.system('route webhook to workspace', async (tx) => {
      const result = await tx.execute<{
        channel_id: string;
        workspace_id: string;
        status: string;
      }>(
        sql`SELECT * FROM app_route_channel(${input.channelKind}::channel_type, ${input.channelExternalId})`,
      );
      return result.rows[0] ?? null;
    });

    if (!route) {
      // An account we do not host. Recorded as ignored rather than failed:
      // nothing is wrong here, and alerting on it would fire for every
      // stray delivery aimed at a bot or number that is not ours.
      await this.mark(claimed, 'ignored', `unknown ${input.channelKind} account`);
      this.logger.warn(
        { externalId: input.externalId, kind: input.channelKind },
        'Webhook for an account we do not host',
      );
      return;
    }

    const ctx: TenantContext = {
      workspaceId: route.workspace_id,
      userId: null,
      // The platform acting for a provider, not a signed-in person.
      // Permission checks do not apply here; RLS still does.
      role: 'owner',
      hasSupportGrant: false,
      requestId,
    };

    try {
      await input.work(ctx, route.channel_id);
      await this.mark(claimed, 'processed', null);
    } catch (error) {
      // Recorded as failed and left for the sweep. The response is still
      // 2xx, because asking the provider to redeliver would re-run the
      // ledger insert, find the row and skip — so a retry has to come from
      // us, not from them.
      await this.mark(claimed, 'failed', error instanceof Error ? error.message : 'unknown error');
      this.logger.error({ err: error, externalId: input.externalId }, 'Webhook handling failed');
    }
  }

  private async mark(
    id: string,
    state: 'processed' | 'failed' | 'ignored',
    lastError: string | null,
  ): Promise<void> {
    await this.db.system('webhook ledger update', async (tx) => {
      await tx
        .update(schema.webhookEvent)
        .set({
          state,
          lastError: lastError?.slice(0, 500) ?? null,
          processedAt: new Date(),
          attempts: sql`${schema.webhookEvent.attempts} + 1`,
        })
        .where(and(eq(schema.webhookEvent.id, id)));
    });
  }
}
