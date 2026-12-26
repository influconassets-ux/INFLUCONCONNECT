/**
 * Takeover and hand-back rules (task 1.3.2, PRD IN-02 and IN-04).
 *
 * IN-02 says that once a staff member takes over, the AI must not send on
 * that conversation. Taken alone that rule has a hole: a staff member who
 * takes over and then becomes unavailable — goes home, gets busy, closes the
 * tab — leaves the customer with nobody answering and the AI locked out. The
 * customer experiences the takeover as silence.
 *
 * So a takeover is held, not owned. It ends when:
 *
 *   1. the staff member hands it back deliberately;
 *   2. they go idle while the customer waits, and the workspace's
 *      auto-return window passes;
 *   3. their session ends, which the sweep sees as idleness.
 *
 * Case 2 is refused for conversations taken over because of a complaint, a
 * refund or a safety risk. Letting the AI resume there is worse than a
 * delay: the customer asked for a human, and a cheerful automated reply over
 * an unresolved complaint is the kind of thing that ends up in a screenshot.
 * Those escalate to the owner instead, and only a person can release them.
 *
 * Everything here is pure and takes its clock as an argument, so the rules
 * are testable without a database, a queue or a wall clock. The sweep in the
 * worker decides nothing on its own; it asks this.
 */

/**
 * Mirrors the handover_reason enum in the database. Declared here rather
 * than imported from the schema so this file stays free of any database
 * dependency; the drift test compares the two.
 */
export const HANDOVER_REASONS = [
  'customer_requested',
  'sensitive_topic',
  'low_confidence',
  'no_source',
  'refund_or_complaint',
  'safety_risk',
  'model_unavailable',
  'staff_initiated',
] as const;

export type HandoverReason = (typeof HANDOVER_REASONS)[number];

/**
 * Handover reasons that must never be released automatically.
 *
 * Narrow on purpose. 'low_confidence' and 'no_source' mean the AI did not
 * know the answer, not that the customer is upset, so those come back.
 */
export const NO_AUTO_RETURN_REASONS = [
  'refund_or_complaint',
  'safety_risk',
  'customer_requested',
] as const satisfies readonly HandoverReason[];

export interface InboxSettings {
  /** Customer waiting with no reply at all: raise an alert after this. */
  readonly waitingAlertMinutes: number;
  /** Staff holding a chat but not acting while the customer waits. */
  readonly staffIdleAlertMinutes: number;
  /** Whether an idle takeover is released back to the AI at all. */
  readonly autoReturnToAi: boolean;
  /** How long idle before the release. Must exceed staffIdleAlertMinutes. */
  readonly autoReturnMinutes: number;
}

export const DEFAULT_INBOX_SETTINGS: InboxSettings = {
  waitingAlertMinutes: 5,
  staffIdleAlertMinutes: 5,
  autoReturnToAi: true,
  autoReturnMinutes: 15,
};

export interface HeldConversation {
  /** True while a staff member holds this conversation. */
  readonly staffHandling: boolean;
  /** Why it was taken over. Decides whether auto-return is permitted. */
  readonly handoverReason: HandoverReason | null;
  /** Last time the holder did anything: replied, noted, assigned. */
  readonly staffLastActivityAt: Date | null;
  /** Set while the customer waits for any reply; null when none is owed. */
  readonly awaitingReplySince: Date | null;
  /**
   * The assistant has been switched off for this conversation.
   *
   * Set both by a staff takeover and by the assistant handing over on its
   * own. The second case has no holder at all -- the constraint on
   * `conversation` will not allow `staff_handling` without a named person,
   * so a self-handover leaves the state `ai_active` with the assistant
   * off and an alert raised for whoever picks it up.
   *
   * If nobody does, the conversation used to sit there forever: the
   * assistant would not answer and the sweep could not see it, because it
   * only looked at conversations a person was holding. One unanswerable
   * question killed the assistant for that customer permanently.
   */
  readonly aiDisabled: boolean;
}

export type HandoverAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'alert-staff-idle'; readonly idleMinutes: number }
  | { readonly kind: 'escalate-to-owner'; readonly idleMinutes: number }
  | { readonly kind: 'return-to-ai'; readonly idleMinutes: number };

/**
 * What, if anything, should happen to a held conversation right now.
 *
 * Returns one action, the most severe that applies, so the caller never has
 * to rank them. Called by the sweep once a minute per held conversation.
 */
export function reviewTakeover(
  conversation: HeldConversation,
  settings: InboxSettings,
  now: Date,
): HandoverAction {
  // Either a person is holding it, or the assistant handed it over and
  // nobody picked it up. Both are a customer waiting on a human; only the
  // first has a human attached.
  const held = conversation.staffHandling || conversation.aiDisabled;
  if (!held) {
    return { kind: 'none' };
  }

  // Nothing is owed to the customer, so an idle holder is not a problem.
  // This is the common case: a staff member finished the conversation and
  // simply has not closed it.
  if (!conversation.awaitingReplySince) {
    return { kind: 'none' };
  }

  // No recorded activity means the takeover itself was the last act; the
  // caller stamps staff_last_activity_at at takeover, so this is a repair
  // path rather than an expected state. Treat the wait as the idleness.
  const since = conversation.staffLastActivityAt ?? conversation.awaitingReplySince;
  const idleMinutes = minutesBetween(since, now);

  const sensitive = isSensitive(conversation.handoverReason);
  const mayReturn = settings.autoReturnToAi && !sensitive;

  if (mayReturn && idleMinutes >= settings.autoReturnMinutes) {
    return { kind: 'return-to-ai', idleMinutes };
  }

  if (idleMinutes >= settings.staffIdleAlertMinutes) {
    // A sensitive conversation that has gone past the window it would
    // otherwise have been released at is no longer an ordinary nudge: the
    // customer asked for a human and has not had one.
    if (sensitive && idleMinutes >= settings.autoReturnMinutes) {
      return { kind: 'escalate-to-owner', idleMinutes };
    }
    return { kind: 'alert-staff-idle', idleMinutes };
  }

  return { kind: 'none' };
}

/**
 * Whether an unheld conversation has kept a customer waiting too long
 * (IN-04). Separate from the takeover rules: this one catches the AI failing
 * to answer, not a person.
 */
export function waitingTooLong(
  awaitingReplySince: Date | null,
  settings: InboxSettings,
  now: Date,
): boolean {
  if (!awaitingReplySince) return false;
  return minutesBetween(awaitingReplySince, now) >= settings.waitingAlertMinutes;
}

/**
 * Whether this takeover may ever be released without a person deciding.
 *
 * Exposed so the inbox can say so in the interface, rather than leaving a
 * staff member to discover it from behaviour.
 */
export function isSensitive(reason: HandoverReason | null): boolean {
  return reason !== null && (NO_AUTO_RETURN_REASONS as readonly string[]).includes(reason);
}

/**
 * Normalise stored settings, falling back field by field.
 *
 * Settings come from a jsonb column. The database constrains the shape, but
 * a row written before a field existed would be missing it, and a missing
 * auto-return window must not read as zero — that would release every
 * takeover the instant it was made.
 */
export function readInboxSettings(value: unknown): InboxSettings {
  const source = isRecord(value) ? value : {};

  const settings: InboxSettings = {
    waitingAlertMinutes: positiveInt(
      source.waitingAlertMinutes,
      DEFAULT_INBOX_SETTINGS.waitingAlertMinutes,
    ),
    staffIdleAlertMinutes: positiveInt(
      source.staffIdleAlertMinutes,
      DEFAULT_INBOX_SETTINGS.staffIdleAlertMinutes,
    ),
    autoReturnToAi:
      typeof source.autoReturnToAi === 'boolean'
        ? source.autoReturnToAi
        : DEFAULT_INBOX_SETTINGS.autoReturnToAi,
    autoReturnMinutes: positiveInt(
      source.autoReturnMinutes,
      DEFAULT_INBOX_SETTINGS.autoReturnMinutes,
    ),
  };

  // Invariant the database also enforces. Repeated here because a stored row
  // that predates the constraint would otherwise return a chat to the AI
  // before anyone had been told it needed attention.
  if (settings.autoReturnMinutes <= settings.staffIdleAlertMinutes) {
    return { ...settings, autoReturnMinutes: settings.staffIdleAlertMinutes + 1 };
  }

  return settings;
}

const MAX_MINUTES = 1_440;

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < 1 || rounded > MAX_MINUTES) return fallback;
  return rounded;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function minutesBetween(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / 60_000;
}
