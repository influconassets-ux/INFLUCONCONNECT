/**
 * The 24-hour service window (PRD CH-01, Scope of Work task 1.2.3).
 *
 * Meta permits a business to send free-form text only within 24 hours of the
 * customer's last message. Outside that window the only thing that may go out
 * is a template the customer's provider has already approved.
 *
 * This module is the one place that decides. It is pure and takes the clock
 * as an argument, so the boundary behaviour is testable rather than hoped for
 * — the hour before expiry and the minute after are both covered by tests.
 *
 * Getting this wrong is not a cosmetic bug. Sending outside the window gets
 * the business's number rate-limited and, repeated, disconnected, which takes
 * their customer channel offline. The database enforces the same rule with a
 * trigger (`app_enforce_service_window`), so a code path that forgets to call
 * this one fails loudly instead of silently breaking policy.
 */

/** Channel kinds that Meta's session rules apply to. */
const SESSION_WINDOW_CHANNELS = new Set(['whatsapp', 'instagram']);

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How close to expiry the inbox should start warning staff.
 *
 * Staff need time to write a reply, so the warning is not the last minute.
 */
export const SERVICE_WINDOW_WARNING_MS = 60 * 60 * 1000;

export type SendKind = 'free_form' | 'template';

export interface ServiceWindowInput {
  readonly channelKind: string;
  /** When the customer last wrote. Null means they never have. */
  readonly lastCustomerMessageAt: Date | null;
  readonly now: Date;
}

export interface ServiceWindowState {
  /** False for channels Meta's rules do not cover, such as the web widget. */
  readonly applies: boolean;
  readonly open: boolean;
  /** Milliseconds until the window shuts; 0 once it has. */
  readonly msRemaining: number;
  readonly expiresAt: Date | null;
  /** True while the window is open but closing soon. */
  readonly closingSoon: boolean;
}

export function serviceWindow(input: ServiceWindowInput): ServiceWindowState {
  if (!SESSION_WINDOW_CHANNELS.has(input.channelKind)) {
    return {
      applies: false,
      open: true,
      msRemaining: Infinity,
      expiresAt: null,
      closingSoon: false,
    };
  }

  if (!input.lastCustomerMessageAt) {
    // The business has never heard from this contact. There is no window to
    // be inside, so free text is not permitted — only a template.
    return { applies: true, open: false, msRemaining: 0, expiresAt: null, closingSoon: false };
  }

  const expiresAt = new Date(input.lastCustomerMessageAt.getTime() + SERVICE_WINDOW_MS);
  const msRemaining = expiresAt.getTime() - input.now.getTime();

  return {
    applies: true,
    open: msRemaining > 0,
    msRemaining: Math.max(0, msRemaining),
    expiresAt,
    closingSoon: msRemaining > 0 && msRemaining <= SERVICE_WINDOW_WARNING_MS,
  };
}

export interface SendPermission {
  readonly allowed: boolean;
  /** Machine-readable, safe to log and to show staff in the inbox. */
  readonly reason: 'open' | 'template' | 'not_applicable' | 'window_closed';
}

/**
 * May this message be sent right now?
 *
 * Default-deny in the sense that matters here: anything that is not provably
 * inside the window, or provably a template, is refused.
 */
export function canSend(input: ServiceWindowInput, kind: SendKind): SendPermission {
  const state = serviceWindow(input);

  if (!state.applies) {
    return { allowed: true, reason: 'not_applicable' };
  }
  if (kind === 'template') {
    // Templates are the mechanism for reaching someone outside the window;
    // whether this particular contact may receive a marketing template is a
    // separate consent question, answered by the follow-up rules (WF-04).
    return { allowed: true, reason: 'template' };
  }
  return state.open
    ? { allowed: true, reason: 'open' }
    : { allowed: false, reason: 'window_closed' };
}
