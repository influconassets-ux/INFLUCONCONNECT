import type { ChatProvider, Completion, CompletionRequest } from './types.js';

/**
 * Primary model, backup model, and a floor under both (task 1.4.4).
 *
 * The acceptance test for 1.4.4 is "backup answers when the main model is
 * off", so failing over is the feature, not an operational nicety. The
 * order is fixed and the reason each provider was skipped is reported,
 * because "the AI stopped answering" is otherwise impossible to diagnose
 * from the outside.
 *
 * A provider that is not configured is skipped without a request: trying it
 * to find out would cost every customer a timeout.
 */

export interface PoolAttempt {
  readonly provider: string;
  readonly outcome: 'answered' | 'declined' | 'failed' | 'skipped';
  readonly detail?: string;
}

export interface PoolResult extends Completion {
  /** False only when nothing in the pool could answer at all. */
  readonly available: boolean;
  /** Every provider tried, in order. For logs and the failed-jobs list. */
  readonly attempts: readonly PoolAttempt[];
}

export class ModelPool {
  // Written out rather than declared as a constructor parameter property:
  // the tests import this file as TypeScript and run it under Node's
  // type-stripping, which does not support that shorthand.
  private readonly providers: readonly ChatProvider[];

  constructor(providers: readonly ChatProvider[]) {
    this.providers = providers;
  }

  async complete(request: CompletionRequest, signal: AbortSignal): Promise<PoolResult> {
    const attempts: PoolAttempt[] = [];

    for (const provider of this.providers) {
      if (!provider.configured) {
        attempts.push({ provider: provider.name, outcome: 'skipped', detail: 'not configured' });
        continue;
      }

      try {
        const completion = await provider.complete(request, signal);

        if (completion.text) {
          attempts.push({ provider: provider.name, outcome: 'answered' });
          return { ...completion, available: true, attempts };
        }

        // The provider worked and chose not to answer. That is a real
        // answer about this question, so the backup is unlikely to do
        // better — but it costs little to ask, and an outage dressed up as
        // a refusal is a thing that happens.
        attempts.push({ provider: provider.name, outcome: 'declined' });
      } catch (error) {
        attempts.push({
          provider: provider.name,
          outcome: 'failed',
          // Whatever the provider threw, only its message is kept — and
          // only for operators. A provider's error text has no business in
          // front of a customer.
          detail: error instanceof Error ? error.message : 'unexpected failure',
        });
      }
    }

    return {
      text: null,
      confidence: 0,
      model: attempts.at(-1)?.provider ?? 'none',
      // Something in the pool ran and declined: that is not an outage.
      available: attempts.some((attempt) => attempt.outcome === 'declined'),
      attempts,
    };
  }
}
