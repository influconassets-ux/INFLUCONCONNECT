/**
 * Error reporting, and the redaction that has to happen before it.
 *
 * Two things live here, and they are together on purpose.
 *
 * The registry exists so the worker can report a failed job without taking a
 * dependency on an error-reporting vendor. The API installs a reporter at
 * boot; the worker calls `reportError`. Run standalone, with nothing
 * installed, every call is a no-op — which is also what happens in tests and
 * on a laptop, so neither needs a fake.
 *
 * The redaction exists because an error message from this application is not
 * safe to forward anywhere by default. Telegram puts the bot token in the
 * request path, so any HTTP error that quotes its own URL quotes a
 * credential. `pg` and `ioredis` quote connection strings, which carry the
 * password. Google's API takes its key in the query string. None of that is
 * hypothetical or rare; it is the ordinary text of an ordinary failure, and
 * it would otherwise be sent to a third party and kept there.
 */

/** What a reporter is told about the failure, beyond the error itself. */
export interface ErrorReport {
  /** Correlates the report with the log line and the client's response. */
  readonly requestId?: string;
  /** Our own error code, where the failure had one. */
  readonly code?: string;
  readonly status?: number;
  /** A workspace id is a random uuid, not customer data. */
  readonly workspaceId?: string;
  readonly queue?: string;
  readonly jobId?: string;
}

export type ErrorReporter = (error: unknown, report: ErrorReport) => void;

let installed: ErrorReporter | null = null;

/**
 * Install the process-wide reporter, or clear it with null.
 *
 * Called once at boot by whichever process has the SDK. Later calls replace
 * the previous reporter rather than adding to it: one process, one
 * destination.
 */
export function setErrorReporter(reporter: ErrorReporter | null): void {
  installed = reporter;
}

/** Whether anything is listening. For a boot log line, not for branching. */
export function hasErrorReporter(): boolean {
  return installed !== null;
}

/**
 * Report a failure, if anything is listening.
 *
 * Never throws. A reporter that fails must not turn a handled error into an
 * unhandled one — the caller is already on an error path and usually in a
 * `catch`, where a second throw would replace the real failure with this one.
 */
export function reportError(error: unknown, report: ErrorReport = {}): void {
  if (!installed) return;

  try {
    installed(error, report);
  } catch {
    // Deliberately swallowed. See above.
  }
}

/**
 * Credentials this application's own errors are known to quote.
 *
 * Each entry is here because a real failure in this codebase produces it, not
 * because it is a plausible shape of secret. Order matters only in that the
 * connection-string rule runs before the generic query-parameter rule.
 */
const SECRETS: readonly (readonly [RegExp, string])[] = [
  // Telegram bot tokens. They appear in the API path itself
  // (api.telegram.org/bot<token>/sendMessage), so a fetch error that includes
  // its own URL includes the token. The id is kept: it identifies which bot
  // failed and is not a secret on its own.
  [/\bbot(\d{5,})(?::[A-Za-z0-9_-]{20,})/g, 'bot$1:<redacted>'],

  // The same token quoted without the "bot" prefix.
  [/\b(\d{8,12}):(?:AA[A-Za-z0-9_-]{30,})/g, '$1:<redacted>'],

  // Postgres and Redis URLs, as pg and ioredis quote them on a connection
  // failure. The user is kept; it is in render.yaml anyway and tells you
  // which role could not connect, which is usually the whole question.
  [
    /\b(postgres(?:ql)?|rediss?|amqps?|mongodb(?:\+srv)?):\/\/([^:/\s@]+):[^@\s]+@/gi,
    '$1://$2:<redacted>@',
  ],

  // Authorization headers, if one ever reaches an error message.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <redacted>'],

  // Google AI Studio keys, which travel in a query parameter.
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '<redacted>'],

  // Any remaining credential in a query string. Last, so the rules above can
  // give a more specific replacement first.
  [/([?&](?:key|api_?key|access_?token|token|secret|password)=)[^&\s"']+/gi, '$1<redacted>'],
];

/**
 * Remove known credentials from text.
 *
 * Applied to the whole serialised event rather than to chosen fields, because
 * the field a token turns up in is the one nobody thought of. A stack frame's
 * source line, a breadcrumb, an HTTP integration's URL, the `cause` chain of
 * a wrapped error — all of them are strings this has to reach.
 *
 * It is a filter, not a guarantee. It catches what this application is known
 * to leak. It is not a reason to put a secret in an error message on purpose.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRETS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
