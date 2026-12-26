import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';

import { RedisService } from '../redis/redis.service';

/**
 * Queue names and job payloads.
 *
 * Mirrors `backend/worker/src/queues.ts`. The API only ever produces; the worker
 * consumes. Keeping the producer here rather than sending to providers inline
 * is what makes System Design section 17 true in practice: "a slow outside
 * service does not lose customer messages". A webhook is acknowledged as soon
 * as it is persisted, and the send happens on a worker that can retry.
 */

export const QUEUE = {
  INBOUND: 'inbound',
  AI: 'ai',
  OUTBOUND: 'outbound',
  SCHEDULED: 'scheduled',
  QA: 'qa',
} as const;

export interface QueueDepth {
  readonly name: string;
  readonly waiting: number;
  readonly active: number;
  readonly delayed: number;
  readonly failed: number;
}

export interface InboundJob {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly requestId: string;
}

export interface OutboundJob {
  readonly workspaceId: string;
  readonly conversationId: string;
  /** The already-persisted message row to send. */
  readonly messageId: string;
  readonly requestId: string;
}

export interface QaJob {
  readonly workspaceId: string;
  readonly runId: string;
  readonly itemId: string;
  readonly requestId: string;
}

/** Retry schedule from System Design section 17: 5s, 30s, 2min, 10min. */
const ATTEMPTS = 4;

@Injectable()
export class QueueService implements OnApplicationShutdown {
  private readonly logger = new Logger(QueueService.name);
  private readonly connection: Redis;
  private readonly queues = new Map<string, Queue>();

  constructor(redis: RedisService) {
    // BullMQ holds blocking commands open, so it gets its own socket.
    this.connection = redis.connect('influcon-api-queue');
  }

  /**
   * Enqueue an inbound message for routing and an AI reply.
   *
   * The job id is derived from the message id (with a hyphen, because
   * BullMQ refuses a colon in a custom id), so a webhook replayed by Meta
   * — which we have already de-duplicated at the database — cannot produce a
   * second reply even if it somehow reaches this point twice.
   */
  async enqueueInbound(job: InboundJob): Promise<void> {
    await this.add(QUEUE.INBOUND, 'route', job, `inbound-${job.messageId}`, job.conversationId);
  }

  /**
   * Enqueue one question of the 50-question test (AI-07).
   *
   * Answered by the same worker, the same retrieval and the same decision
   * rules that answer a real customer. That is the whole point of the test,
   * so it goes through the queue rather than being answered inline here.
   */
  async enqueueQaItem(job: QaJob): Promise<void> {
    await this.add(QUEUE.QA, 'answer', job, `qa-${job.itemId}`, job.runId);
  }

  /** Enqueue a persisted outbound message for delivery. */
  async enqueueOutbound(job: OutboundJob): Promise<void> {
    await this.add(QUEUE.OUTBOUND, 'send', job, `outbound-${job.messageId}`, job.conversationId);
  }

  private async add(
    queueName: string,
    jobName: string,
    data: object,
    jobId: string,
    groupKey: string,
  ): Promise<void> {
    try {
      await this.queue(queueName).add(jobName, data, {
        jobId,
        attempts: ATTEMPTS,
        backoff: { type: 'influcon' },
        removeOnComplete: { age: 3_600, count: 1_000 },
        // A failed job is the record of a customer message that was never
        // answered. It stays until an operator deals with it.
        removeOnFail: false,
        // FIFO per conversation: a customer's second message is never
        // answered before their first.
        ...(groupKey ? { group: { id: `conv-${groupKey}` } } : {}),
      });
    } catch (error) {
      // The message is already persisted, so a queue outage delays delivery
      // rather than losing it — the scheduled sweep picks up anything that
      // never left 'pending'.
      this.logger.error({ err: error, queueName, jobId }, 'Could not enqueue job');
      throw error;
    }
  }

  /**
   * How much work is waiting, per queue.
   *
   * For the console's health screen. Reads every queue the API knows how to
   * produce to, including ones it never writes itself — a backlog on a
   * queue only the worker fills is exactly the backlog nobody notices.
   *
   * Throws rather than returning zeroes when Redis is unreachable. A health
   * screen showing a confident zero during an outage is worse than one
   * showing nothing.
   */
  async depths(): Promise<QueueDepth[]> {
    const names = [...Object.values(QUEUE), 'lead'];

    return Promise.all(
      names.map(async (name) => {
        const counts = await this.queue(name).getJobCounts(
          'waiting',
          'active',
          'delayed',
          'failed',
        );

        return {
          name,
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
        };
      }),
    );
  }

  private queue(name: string): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.connection });
      this.queues.set(name, queue);
    }
    return queue;
  }

  async onApplicationShutdown(): Promise<void> {
    for (const queue of this.queues.values()) {
      await queue.close().catch(() => undefined);
    }
    await this.connection.quit().catch(() => this.connection.disconnect());
  }
}
