import * as Sentry from '@sentry/node';

import type { Env } from '@influcon/config';
import { redactSecrets, setErrorReporter } from '@influcon/shared';

/**
 * Error reporting to Sentry.
 *
 * Only errors. Tracing and profiling are off, and not because they are
 * useless: one instance on Render's free tier runs the API and every job
 * worker in a single 512 MB process, and the SDK's instrumentation already
 * costs about 33 MB resident and half a second of startup. Spans on top of
 * that buy latency numbers at the price of the headroom that keeps the
 * process alive. Turn them on when the workers move back out.
 *
 * This is the only place the SDK is configured. Everything else reports
 * through `reportError` from @influcon/shared, so the worker — which also
 * runs in this process — needs no dependency on Sentry at all.
 */

/**
 * Failures that are not defects and would only train people to ignore the
 * inbox. Each is a client or network fact, not something to fix in code.
 */
const NOT_OUR_BUG: readonly (string | RegExp)[] = [
  // A browser or proxy hung up mid-response. Common on mobile networks.
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  // Render stops a free instance after 15 minutes. Shutdown is not an error.
  /Connection is closed/i,
];

/**
 * Everything the SDK would otherwise collect about people, switched off.
 *
 * Read the defaults before changing any of this. As of v11 the Sentry SDK
 * collects all of it unless told not to — the v10 `sendDefaultPii: false` no
 * longer exists, and the new defaults are the opposite way round. For an
 * ordinary web service that is a reasonable trade. This is a multi-tenant
 * inbox, and every one of these categories is somebody's customer:
 *
 *   genAI            the prompt and the completion — the customer's message
 *                    and the reply we wrote back to them
 *   httpBodies       the webhook payload, which is the message again
 *   databaseQueryData  bound query parameters: names, phone numbers
 *   queues           job arguments, which carry conversation ids
 *   stackFrameVariables  locals at the throw site, where the message text
 *                    very often is
 *   cookies          the session cookie, which is a live credential
 *   userInfo         the end customer's IP address
 *
 * None of it is needed to fix a crash. A stack trace and a request id are.
 *
 * `satisfies ExhaustiveDataCollection` is the point of writing it out in
 * full rather than listing the few that worried us: the type requires every
 * key, so when a future SDK version adds a category, this stops compiling
 * and somebody has to decide about it. A new kind of customer data must not
 * start flowing because a minor upgrade defaulted it to on.
 */
const NOTHING_ABOUT_ANYONE = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  // Lines of our own source around each frame. Our code, not anyone's data,
  // and it is most of what makes a stack trace worth reading.
  frameContextLines: 5,
} satisfies Sentry.ExhaustiveDataCollection;

/**
 * Start reporting, if a DSN is configured.
 *
 * Returns whether it started, for the boot log. In development there is
 * usually no DSN, and that is not a warning — an error on a laptop is already
 * on the screen.
 */
export function initSentry(env: Env): boolean {
  if (!env.SENTRY_DSN) return false;

  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,

    // Render exposes the deployed commit. Without it every event is attributed
    // to "unknown", and the first question about any error is which version
    // produced it.
    release: process.env.RENDER_GIT_COMMIT,

    // Profiling needs @sentry/profiling-node, which is not installed, so
    // there is nothing to switch off there.
    tracesSampleRate: 0,

    dataCollection: NOTHING_ABOUT_ANYONE,

    ignoreErrors: [...NOT_OUR_BUG],

    beforeSend: (event) => scrub(event),
  });

  // Everything in the codebase reports through this, including the job
  // workers running in this same process.
  setErrorReporter((error, report) => {
    Sentry.withScope((scope) => {
      if (report.requestId) scope.setTag('request_id', report.requestId);
      if (report.code) scope.setTag('error_code', report.code);
      if (report.status) scope.setTag('http_status', String(report.status));
      if (report.workspaceId) scope.setTag('workspace_id', report.workspaceId);
      if (report.queue) scope.setTag('queue', report.queue);
      if (report.jobId) scope.setContext('job', { id: report.jobId, queue: report.queue });

      Sentry.captureException(error);
    });
  });

  return true;
}

/**
 * Strip credentials from an event, whatever field they are in.
 *
 * Done over the serialised event rather than over chosen fields, because the
 * field a token turns up in is the one nobody thought of: a stack frame's
 * source line, a breadcrumb URL, the message of a wrapped error's `cause`.
 * Sentry events are plain data by the time `beforeSend` sees them, so the
 * round trip is safe, and an error is rare enough that its cost does not
 * matter.
 *
 * If serialising ever fails, the event is dropped rather than sent
 * unredacted. Losing one report is recoverable; publishing a bot token to a
 * third party is not.
 */
function scrub(event: Sentry.ErrorEvent): Sentry.ErrorEvent | null {
  try {
    return JSON.parse(redactSecrets(JSON.stringify(event))) as Sentry.ErrorEvent;
  } catch {
    return null;
  }
}

/** Flush buffered events on shutdown. Render gives a short grace period. */
export async function flushSentry(timeoutMs = 2_000): Promise<void> {
  await Sentry.flush(timeoutMs).catch(() => undefined);
}
