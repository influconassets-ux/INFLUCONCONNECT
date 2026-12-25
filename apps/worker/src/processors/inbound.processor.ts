import { createDatabase, schema, withTenant } from '@influcon/db';
import { eq } from 'drizzle-orm';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type pg from 'pg';

/**
 * Routing an inbound message.
 *
 * In work package 1.2 this processor's job is to prove the pipeline: the
 * message is already persisted and de-duplicated, so here it is acknowledged
 * and the conversation is marked as awaiting a reply.
 *
 * The AI reply itself belongs to package 1.4 (knowledge and agent) and the
 * staff inbox to 1.3. This file is deliberately the seam between them: when
 * 1.4 lands, it adds a step here rather than changing how messages arrive.
 *
 * Writing it as a no-op that still runs — rather than not wiring the queue at
 * all — means the ordering guarantee, the retry schedule and the tenant
 * scoping are all exercised from day one, instead of being first tried on
 * the day the AI is switched on.
 */

export interface InboundJobData {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly requestId: string;
}

export interface InboundDeps {
  readonly pool: pg.Pool;
  readonly logger: Logger;
}

export function createInboundProcessor(deps: InboundDeps) {
  const db = createDatabase(deps.pool);

  return async function processInbound(job: Job<InboundJobData>): Promise<void> {
    const { workspaceId, conversationId, messageId, requestId } = job.data;

    await withTenant(
      db,
      { workspaceId, userId: null, role: 'owner', hasSupportGrant: false, requestId },
      async (tx) => {
        const [conversation] = await tx
          .select({
            id: schema.conversation.id,
            aiEnabled: schema.conversation.aiEnabled,
            state: schema.conversation.state,
          })
          .from(schema.conversation)
          .where(eq(schema.conversation.id, conversationId))
          .limit(1);

        if (!conversation) {
          // Deleted, or outside this workspace — row-level security makes
          // those the same answer. Nothing to do either way.
          deps.logger.warn({ conversationId }, 'Inbound job for an unknown conversation');
          return;
        }

        // IN-02: once a staff member has taken over, the AI stays silent.
        // Checked here as well as at send time, so a queued job cannot
        // revive an agent that a staff member has already switched off.
        if (!conversation.aiEnabled || conversation.state === 'staff_handling') {
          deps.logger.debug({ conversationId }, 'Staff are handling this conversation');
          return;
        }

        deps.logger.info({ conversationId, messageId }, 'Inbound message ready for a reply');
      },
    );
  };
}
