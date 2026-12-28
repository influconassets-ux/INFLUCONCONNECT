import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import pino from 'pino';

import { loadEnv } from '@influcon/config';
import { configureTypeParsers, createPool } from '@influcon/db';
import { reportError } from '@influcon/shared';

import {
  aiWorkerOptions,
  backoffForAttempt,
  INBOX_SWEEP_INTERVAL_MS,
  INBOX_SWEEP_JOB,
  INBOX_SWEEP_SCHEDULER,
  QUEUE,
  QUEUE_OPTIONS,
  WORKER_OPTIONS,
} from './queues.js';
import { createOutboundProcessor } from './processors/outbound.processor.js';
import { createInboundProcessor } from './processors/inbound.processor.js';
import { createLeadProcessor } from './processors/lead.processor.js';
import { createInboxSweepProcessor } from './processors/inbox-sweep.processor.js';
import { createReplyProcessor, type ReplyJobData } from './processors/reply.processor.js';
import { createQaProcessor } from './processors/qa.processor.js';

/**
 * Worker entry point.
 *
 * A separate process from the API on purpose: a slow AI provider or a burst
 * of follow-ups must not consume the request threads that staff and
 * customers are waiting on, and the two scale independently.
 *
 * It can also be hosted inside the API process, which is what `startWorkers`
 * is for. That is a concession to hosts whose free tier offers web services
 * and nothing else, and it costs the isolation described above: one slow
 * provider now does compete with requests, and a crash takes both down. Run
 * them apart wherever the bill allows it.
 *
 * Shutdown is the part worth reading. On SIGTERM the workers stop accepting
 * jobs and are given time to finish the one in flight, so a reply is never
 * half-sent — the alternative is a message that reached Meta but was never
 * recorded as sent, which the next deploy would then send again.
 */

const SHUTDOWN_GRACE_MS = 20_000;

/** What a host gets back, so it can drain the workers on its own shutdown. */
export interface RunningWorkers {
  readonly queues: readonly string[];
  readonly stop: () => Promise<void>;
}

/**
 * Start the workers and hand back the means to stop them.
 *
 * `installSignalHandlers` is false when something else owns the process.
 * Two SIGTERM handlers racing to `process.exit` is how a drain gets cut off
 * halfway: the API would be killed mid-request by the worker's handler, or
 * the reverse, and either way something half-finished is left behind.
 */
async function bootstrap(installSignalHandlers = true): Promise<RunningWorkers> {
  const env = loadEnv();
  const logger = pino({
    level: env.LOG_LEVEL,
    // The same redaction list as the API: a worker log is no safer a place
    // for a token than a request log.
    redact: {
      paths: ['accessToken', '*.accessToken', 'credentialsEnc', '*.credentialsEnc', 'token'],
      censor: '[redacted]',
    },
  });

  configureTypeParsers();

  const pool = createPool({
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    ssl: env.DATABASE_SSL,
    applicationName: 'influcon-worker',
  });

  // Refuse to run with a role that can see past row-level security, for the
  // same reason the API does: otherwise every isolation policy is decorative
  // and nothing would notice.
  const { rows } = await pool.query<{ role: string; rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
  );
  const role = rows[0];
  if (!role || role.rolsuper || role.rolbypassrls) {
    throw new Error('Refusing to start: the worker must use the unprivileged influcon_app role');
  }

  const keys = encryptionKeys(env.ENCRYPTION_KEY_ACTIVE_ID);

  const connection = new IORedis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...(env.REDIS_TLS ? { tls: {} } : {}),
  });
  connection.on('error', (error: Error) => logger.error({ err: error }, 'Redis error'));

  const settings = {
    backoffStrategy: (attemptsMade: number) => backoffForAttempt(attemptsMade),
  };

  // The queues this process writes to, as opposed to the ones it reads.
  const aiLimits = aiWorkerOptions(env.AI_REQUESTS_PER_MINUTE);
  const aiQueue = new Queue(QUEUE.AI, { ...QUEUE_OPTIONS, connection });
  const outboundQueue = new Queue(QUEUE.OUTBOUND, { ...QUEUE_OPTIONS, connection });
  const leadQueue = new Queue(QUEUE.LEAD, { ...QUEUE_OPTIONS, connection });

  // Live inbox updates travel on the same Redis channel the API subscribes
  // to, so a draft written here appears on an open screen without a poll.
  const publisher = connection.duplicate();
  publisher.on('error', (error: Error) => logger.error({ err: error }, 'Redis publish error'));

  const notifyInbox = async (event: {
    type: string;
    conversationId: string;
    workspaceId: string;
  }): Promise<void> => {
    // The event carries a type and two ids and nothing else: a subscriber
    // re-reads through the API, so a notification can never show a reader
    // something they are not allowed to see.
    await publisher.publish('inbox:events', JSON.stringify(event));
  };

  const workers = [
    new Worker(QUEUE.OUTBOUND, createOutboundProcessor({ pool, keys, logger }), {
      ...WORKER_OPTIONS,
      connection,
      settings,
    }),
    new Worker(
      QUEUE.INBOUND,
      createInboundProcessor({
        pool,
        logger,
        enqueueReply: async (data) => {
          await aiQueue.add('reply', data, {
            // One reply job per inbound message, so a webhook replayed by
            // Meta cannot produce a second reply. A hyphen, not a colon:
            // BullMQ refuses a colon in a custom job id, and the API's
            // producer already uses this spelling.
            jobId: `reply-${data.messageId}`,
          });
        },
        enqueueLead: async (data) => {
          // Same spelling rule as above. One capture job per inbound
          // message; the capture itself is idempotent anyway, because the
          // partial unique index from 0014 refuses a second open lead on
          // one conversation.
          await leadQueue.add('capture', data, {
            jobId: `lead-${data.messageId}`,
          });
        },
      }),
      { ...WORKER_OPTIONS, connection, settings },
    ),
    new Worker(
      QUEUE.AI,
      createReplyProcessor({
        pool,
        logger,
        anthropicApiKey: env.ANTHROPIC_API_KEY,
        googleAiApiKey: env.GOOGLE_AI_API_KEY,
        timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
        enqueueOutbound: async (data: ReplyJobData) => {
          if (!data.messageId) return;
          // The same id the API's producer uses, so one message is never
          // queued for sending twice under two different names.
          await outboundQueue.add('send', data, { jobId: `outbound-${data.messageId}` });
        },
        notifyInbox,
      }),
      { ...WORKER_OPTIONS, ...aiLimits, connection, settings },
    ),
    // The 50-question test, on its own queue so a run of fifty does not sit
    // in front of a customer waiting for a reply.
    new Worker(
      QUEUE.QA,
      createQaProcessor({
        pool,
        logger,
        anthropicApiKey: env.ANTHROPIC_API_KEY,
        googleAiApiKey: env.GOOGLE_AI_API_KEY,
        timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
      }),
      { ...WORKER_OPTIONS, ...aiLimits, connection, settings },
    ),
    // The inbox sweep: releases an idle takeover back to the AI and raises
    // waiting alerts. Concurrency 1 — two passes at once would do the same
    // work twice and contend on the same rows for no gain.
    new Worker(QUEUE.LEAD, createLeadProcessor({ pool, logger }), {
      ...WORKER_OPTIONS,
      connection,
      settings,
    }),
    new Worker(QUEUE.SCHEDULED, createInboxSweepProcessor({ pool, logger }), {
      ...WORKER_OPTIONS,
      concurrency: 1,
      connection,
      settings,
    }),
  ];

  // Register the repeat. BullMQ keeps one scheduler entry per key, so
  // starting a second worker process does not double the sweep rate.
  const scheduled = new Queue(QUEUE.SCHEDULED, { ...QUEUE_OPTIONS, connection });
  await scheduled.upsertJobScheduler(
    INBOX_SWEEP_SCHEDULER,
    { every: INBOX_SWEEP_INTERVAL_MS },
    {
      name: INBOX_SWEEP_JOB,
      // A missed sweep is caught by the next one a minute later, so an old
      // queued copy is worth nothing and would only pile up after an outage.
      opts: { removeOnComplete: true, removeOnFail: { count: 50 } },
    },
  );

  for (const worker of workers) {
    worker.on('failed', (job, error) => {
      logger.error({ queue: worker.name, job: job?.id, err: error }, 'Job failed');

      // A failed job is a customer whose message was never answered, which
      // makes it the failure most worth seeing. BullMQ catches these itself,
      // so they never reach the process-level handlers and would otherwise
      // exist only in a log nobody is watching at 9pm on a Sunday.
      //
      // Reported through @influcon/shared rather than a vendor SDK: the API
      // installs the reporter, and running standalone with none installed
      // this is a no-op.
      reportError(error, { queue: worker.name, jobId: job?.id });
    });
    worker.on('error', (error) => {
      logger.error({ queue: worker.name, err: error }, 'Worker error');
    });
  }

  logger.info(
    { role: role.role, queues: workers.map((w) => w.name) },
    `worker started in ${env.NODE_ENV}`,
  );

  let draining: Promise<void> | null = null;

  /** Stop taking work and finish what is in hand. Safe to call twice. */
  const drain = (): Promise<void> => {
    draining ??= (async () => {
      logger.info('draining');
      await Promise.all(workers.map((worker) => worker.close()));
      await publisher.quit().catch(() => publisher.disconnect());
      await connection.quit().catch(() => connection.disconnect());
      await pool.end();
      logger.info('drained');
    })();
    return draining;
  };

  if (installSignalHandlers) {
    const shutdown = (signal: string): void => {
      logger.info({ signal }, 'shutting down');

      // A hard cap, so a wedged job cannot keep a pod alive past the
      // orchestrator's own patience and get SIGKILLed mid-write anyway.
      const timer = setTimeout(() => {
        logger.warn('drain timed out; exiting');
        process.exit(1);
      }, SHUTDOWN_GRACE_MS);
      timer.unref();

      void drain().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }

  return { queues: workers.map((worker) => worker.name), stop: drain };
}

/**
 * Run the workers inside a process that is not theirs.
 *
 * The host owns the signals and must call `stop()` from its own shutdown,
 * or jobs in flight are abandoned rather than finished.
 */
export async function startWorkers(): Promise<RunningWorkers> {
  return bootstrap(false);
}

/**
 * The encryption key ring, read from ENCRYPTION_KEY_<ID> variables.
 *
 * Same scheme as the API, so rotation is one operation for both processes.
 */
function encryptionKeys(activeKeyId: string): ReadonlyMap<string, Buffer> {
  const keys = new Map<string, Buffer>();

  for (const [name, value] of Object.entries(process.env)) {
    const match = /^ENCRYPTION_KEY_([A-Z0-9_]+)$/.exec(name);
    const id = match?.[1];
    if (!id || id === 'ACTIVE_ID' || !value) continue;
    keys.set(id.toLowerCase(), Buffer.from(value, 'base64'));
  }

  if (!keys.has(activeKeyId)) {
    throw new Error(`Active encryption key "${activeKeyId}" is not configured`);
  }
  return keys;
}

/**
 * Start only when this file is the program.
 *
 * Imported — by the API running the workers in its own process — this must
 * do nothing, or merely reading the module would start a second set of
 * workers alongside the first.
 */
if (require.main === module) {
  bootstrap().catch((error: unknown) => {
    console.error('[worker] failed to start:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
