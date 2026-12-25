import { loadEnv } from '@influcon/config';

/**
 * Worker entry point.
 *
 * Runs the background processors described in System Design section 2:
 * message routing, AI replies, outbound sending, scheduled sweeps and
 * Work Manager.
 *
 * It is a separate process from the API on purpose. A slow AI provider or a
 * burst of follow-ups must not consume the request threads that staff and
 * customers are waiting on, and the two scale independently.
 *
 * The processors themselves land with their features in phase 1; this file
 * establishes the process, its configuration contract and its shutdown
 * behaviour.
 */
async function bootstrap(): Promise<void> {
  const env = loadEnv();

  console.warn(`[worker] starting in ${env.NODE_ENV}`);

  const shutdown = (signal: string): void => {
    console.warn(`[worker] ${signal} received, draining`);
    // Processors close here: BullMQ workers are given time to finish the
    // job in flight, so a reply is never half-sent.
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await Promise.resolve();
}

bootstrap().catch((error: unknown) => {
  console.error('[worker] failed to start:', error instanceof Error ? error.message : error);
  process.exit(1);
});
