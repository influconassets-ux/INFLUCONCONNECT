/**
 * Application error taxonomy.
 *
 * Every error carries two separate messages:
 *
 *  - `publicMessage` is safe to return over HTTP. It never names a table, a
 *    file path, a stack frame, an internal identifier or whether a given
 *    record exists.
 *  - `message` (the standard Error field) is for logs only.
 *
 * The global exception filter relies on this split. Any error that is not an
 * AppError is reported to the client as a generic 500 with a correlation id,
 * because an unmapped error is, by definition, one nobody has reviewed for
 * information leakage.
 */

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNPROCESSABLE'
  | 'DEPENDENCY_UNAVAILABLE'
  | 'INTERNAL';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNPROCESSABLE: 422,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
  INTERNAL: 500,
};

export interface AppErrorOptions {
  /** Message for the client. Keep it generic. */
  readonly publicMessage?: string;
  /** Structured detail for logs only — never serialised to the client. */
  readonly context?: Record<string, unknown>;
  readonly cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly publicMessage: string;
  readonly context: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.publicMessage = options.publicMessage ?? defaultPublicMessage(code);
    this.context = options.context ?? {};
    Error.captureStackTrace?.(this, AppError);
  }
}

function defaultPublicMessage(code: ErrorCode): string {
  switch (code) {
    case 'VALIDATION_FAILED':
      return 'The request could not be processed as sent.';
    case 'UNAUTHENTICATED':
      return 'Sign in to continue.';
    case 'FORBIDDEN':
      return 'You do not have access to this.';
    case 'NOT_FOUND':
      // Deliberately identical to FORBIDDEN in spirit: we do not confirm
      // whether a record exists in another workspace.
      return 'Not found.';
    case 'CONFLICT':
      return 'That change conflicts with the current state.';
    case 'PAYLOAD_TOO_LARGE':
      return 'The request is too large.';
    case 'UNPROCESSABLE':
      return 'The request could not be completed.';
    case 'RATE_LIMITED':
      return 'Too many requests. Try again shortly.';
    case 'DEPENDENCY_UNAVAILABLE':
      return 'A required service is temporarily unavailable.';
    case 'INTERNAL':
      return 'Something went wrong on our side.';
  }
}

// --- Constructors for the cases we raise most often -------------------------

export const unauthenticated = (message = 'No valid session', ctx?: Record<string, unknown>) =>
  new AppError('UNAUTHENTICATED', message, { context: ctx });

export const forbidden = (message = 'Permission denied', ctx?: Record<string, unknown>) =>
  new AppError('FORBIDDEN', message, { context: ctx });

/**
 * Use for any record the caller may not see — including records that exist in
 * another workspace. Returning 404 rather than 403 denies an attacker the
 * ability to enumerate what exists elsewhere.
 */
export const notFound = (resource: string, ctx?: Record<string, unknown>) =>
  new AppError('NOT_FOUND', `${resource} not found or not visible to caller`, { context: ctx });

/**
 * A conflict with the current state — and the caller is told what it was.
 *
 * The message is the public one. That is the opposite of `unauthenticated`
 * and `notFound`, deliberately: a conflict is a statement about something
 * the caller can already see ("another staff member is handling this",
 * "that content has already been decided on"), so withholding it teaches
 * them nothing they could not discover by refreshing, and leaves them
 * staring at a button that appears broken.
 *
 * For a conflict whose detail must not be published, construct the AppError
 * directly with a separate publicMessage.
 */
export const conflict = (message: string, ctx?: Record<string, unknown>) =>
  new AppError('CONFLICT', message, { publicMessage: message, context: ctx });

/**
 * The request could not be used — and the caller is told why.
 *
 * Same reasoning. These messages name a field or a limit the caller
 * controls; the generic fallback turns every one of them into "the request
 * could not be processed as sent", which is useless on a form.
 *
 * Callers must therefore keep these messages free of internals. The ones in
 * this codebase name a field, a size or a format, and nothing else.
 */
export const validationFailed = (message: string, ctx?: Record<string, unknown>) =>
  new AppError('VALIDATION_FAILED', message, { publicMessage: message, context: ctx });

export const dependencyUnavailable = (dependency: string, cause?: unknown) =>
  new AppError('DEPENDENCY_UNAVAILABLE', `${dependency} is unavailable`, {
    context: { dependency },
    cause,
  });

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
