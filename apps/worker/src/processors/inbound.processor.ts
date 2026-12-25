import { createDatabase, schema, withTenant } from '@influcon/db';
import { eq } from 'drizzle-orm';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type pg from 'pg';

/**
 * Routing an inbound message.
 *
 * The message is already persisted and de-duplicated by the time this runs,
 * so this processor decides one thing: whether the assistant should look at
 * it. If it should, the work is handed to the AI queue rather than done
 * here, because reply generation waits on a model and inbound routing must
 * not.
 *
 * The guards below are the first of two. The reply processor re-checks all
 * of them immediately before it writes, because a job can sit in the
 * backoff schedule for ten minutes and a staff member can take the
 * conversation over in between.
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
  /**
   * Hands the message to the AI queue. Optional so the processor can be
   * tested alone, and so a deployment with the assistant switched off still
   * routes messages into the inbox.
   */
  readonly enqueueReply?: (data: InboundJobData) => Promise<void>;
  /**
   * Hands the message to the lead queue.
   *
   * Called before the assistant guards below, and on purpose: a
   * conversation a staff member has taken over is still a lead, and a
   * workspace running with the assistant switched off still has a pipeline.
   */
  readonly enqueueLead?: (data: InboundJobData) => Promise<void>;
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

        // Lead capture (1.5.1) runs regardless of who is answering, so it
        // comes before every assistant guard below. The two queues are
        // independent: a model outage must not cost the business a lead,
        // and a lead-capture failure must not stop a reply.
        await deps.enqueueLead?.(job.data);

        // IN-02: once a staff member has taken over, the AI stays silent.
        // Checked here as well as at send time, so a queued job cannot
        // revive an agent that a staff member has already switched off.
        if (!conversation.aiEnabled || conversation.state === 'staff_handling') {
          deps.logger.debug({ conversationId }, 'Staff are handling this conversation');
          return;
        }

        deps.logger.info({ conversationId, messageId }, 'Handing the message to the assistant');
        await deps.enqueueReply?.(job.data);
      },
    );
  };
}
