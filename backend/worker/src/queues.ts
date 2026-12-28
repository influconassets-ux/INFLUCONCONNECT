import type { JobsOptions, QueueOptions, WorkerOptions } from 'bullmq';

/**
 * Queue topology and job policy.
 *
 * The queue names mirror System Design section 2: inbound, ai, outbound,
 * scheduled, work, failed.
 *
 * The retry and retention policy below is the operational half of
 * "failed work is retried and never quietly dropped" (System Design
 * section 17).
 */

export const QUEUE = {
  /** Raw inbound messages, already persisted, awaiting routing. */
  INBOUND: 'inbound',
  /** Knowledge search and reply generation. */
  AI: 'ai',
  /**
   * The 50-question test. Separate from AI on purpose: a run of fifty
   * questions must not sit in front of a customer waiting for a reply.
   */
  QA: 'qa',
  /**
   * Lead capture and scoring.
   *
   * Separate from AI because it must run whether or not the assistant is
   * involved: a conversation a staff member took over is still a lead, and
   * a workspace with the assistant switched off still has a pipeline. It
   * does no model work, so it is cheap and never blocks a reply.
   */
  LEAD: 'lead',
  /** Sends to Meta, Telegram and the chat widget. */
  OUTBOUND: 'outbound',
  /** Timers: hold expiry, follow-ups, reminders, daily reports. */
  SCHEDULED: 'scheduled',
  /** Work Manager task extraction and assignment (release 2). */
  WORK: 'work',
} as const;

export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

/**
 * Backoff: 5s, 30s, 2min, 10min — the schedule in System Design section 17.
 *
 * Implemented as a custom strategy rather than exponential, because the
 * document specifies these exact intervals and an on-call engineer should be
 * able to predict when the next attempt lands.
 */
const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000] as const;

export function backoffForAttempt(attemptsMade: number): number {
  const index = Math.min(attemptsMade, BACKOFF_MS.length - 1);
  return BACKOFF_MS[index] ?? 600_000;
}

export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: BACKOFF_MS.length,
  backoff: { type: 'influcon' },
  /**
   * Completed jobs are trimmed; failed jobs are kept.
   *
   * A failed job is evidence — it is the entry in the failed-jobs list that
   * an operator inspects, fixes and replays. Auto-removing failures would
   * delete the record of a customer message that was never answered.
   */
  removeOnComplete: { age: 3_600, count: 1_000 },
  removeOnFail: false,
};

export const QUEUE_OPTIONS: Omit<QueueOptions, 'connection'> = {
  defaultJobOptions: DEFAULT_JOB_OPTIONS,
};

/**
 * How long a worker's blocking read waits before looping, and how often it
 * checks for jobs whose worker died.
 *
 * Both are read from the environment because they are not really performance
 * settings — they are the bill. An idle BullMQ worker is not idle in Redis:
 * at the default five-second drain, six workers re-issue their blocking read
 * about three million times a month, which exhausts a metered Redis (Upstash's
 * free tier allows roughly 500,000 commands) without a single customer having
 * written anything.
 *
 * Raising the drain does NOT make jobs slower to pick up. The read is
 * blocking: a job pushed onto the queue wakes it immediately. The drain only
 * governs how often the loop wakes up to find nothing there.
 *
 * The stall interval is a genuine trade-off and is treated as one. Raising it
 * means a job whose machine died waits that much longer to be reclaimed, so a
 * customer waits that much longer for their answer. Raise it to save money
 * only where a crash is rare and a slow recovery is survivable.
 */
const seconds = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const WORKER_OPTIONS: Omit<WorkerOptions, 'connection'> = {
  // Modest by default; tuned per queue once the pilot gives real numbers.
  concurrency: 5,
  /**
   * Rate limiting is per queue and, for outbound, also per channel and
   * workspace — "slow down before the provider blocks us"
   * (System Design section 19).
   */
  limiter: { max: 50, duration: 1_000 },
  drainDelay: seconds('QUEUE_DRAIN_DELAY_SECONDS', 5),
  // A job whose worker dies is reclaimed after this stall window.
  stalledInterval: seconds('QUEUE_STALLED_INTERVAL_SECONDS', 30) * 1_000,
  maxStalledCount: 2,
};

/**
 * Per-conversation ordering.
 *
 * "One job at a time for each conversation" (System Design section 19). BullMQ
 * guarantees FIFO within a group key, which keeps a customer's second message
 * from being answered before their first.
 */
export function conversationGroupKey(conversationId: string): string {
  return `conv:${conversationId}`;
}

/**
 * Idempotency key for a job.
 *
 * BullMQ deduplicates by job id, so deriving the id from the provider's own
 * event id makes at-least-once webhook delivery safe: a replayed notice
 * produces the same id and is dropped rather than processed twice.
 */
export function idempotentJobId(provider: string, externalId: string): string {
  return `${provider}:${externalId}`;
}

/**
 * The AI queue runs fewer jobs at once than the rest.
 *
 * Each job holds a provider connection for up to fifteen seconds, so the
 * limit here is about how many of those we are willing to have open at
 * once, not about database or CPU load. Three is a starting point; the
 * pilot will give a real number.
 */
export const AI_WORKER_OPTIONS = {
  concurrency: 3,
  limiter: { max: 10, duration: 1_000 },
} as const;

/**
 * The same, with the provider's own rate limit respected.
 *
 * Ten a second was never about the provider. It is a ceiling on how many
 * connections we hold open, and against a model API billed per token it
 * is the right kind of limit. Against a free tier it is the wrong unit
 * entirely: Gemini's free allowance is counted per minute, and a burst
 * well inside ten a second exhausts it in a few seconds.
 *
 * Measured, on the 50-question test with a fresh free key: the run fires
 * all fifty within about twenty seconds, the first twenty-four come back
 * answered, and the rest arrive as 429. The pool then does what it should
 * — fails over to the backup model, which is the same provider and the
 * same quota, and then to the extractive provider, which quotes source
 * text or, below its 0.25 floor, says nothing at all.
 *
 * So the run produced fifteen empty answers and eleven quotations, and
 * every one of them looked like a retrieval or a model problem. None of
 * them were. A seventy-second pause and the same questions answered
 * perfectly.
 *
 * The limit belongs in configuration because it belongs to the account,
 * not the code. Note that both AI-calling queues take this value and
 * share one provider key, so the real ceiling when a test runs during
 * live traffic is twice this number: set it to about half of what the
 * provider allows if both can happen at once.
 */
export function aiWorkerOptions(requestsPerMinute: number) {
  return {
    concurrency: 3,
    limiter: { max: Math.max(1, requestsPerMinute), duration: 60_000 },
  } as const;
}

/**
 * The inbox sweep: one pass a minute.
 *
 * A minute is the resolution of every window it enforces — the shortest
 * configurable idle alert is one minute — and it is cheap: one indexed
 * query over conversations where a customer is actually waiting.
 */
export const INBOX_SWEEP_SCHEDULER = 'inbox-sweep';
export const INBOX_SWEEP_JOB = 'inbox-sweep';
export const INBOX_SWEEP_INTERVAL_MS = 60_000;
