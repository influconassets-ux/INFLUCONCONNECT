import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { isAppError, reportError } from '@influcon/shared';

import { currentRequestId } from './request-context';

/**
 * The single error boundary for HTTP responses.
 *
 * The rule it exists to enforce: a client learns what it needs to correct its
 * own request, and nothing else. No stack traces, no SQL, no driver messages,
 * no file paths, no internal identifiers. Those go to the log, correlated by
 * request id, so support can look up the detail without it ever crossing the
 * network.
 *
 * Anything that is not a recognised error type becomes a flat 500. An
 * unmapped error is one nobody has reviewed for information leakage, and
 * guessing what is safe to forward is how database errors end up in a browser.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exception');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const requestId = currentRequestId();

    const { status, code, message, logLevel, context } = this.classify(exception);

    const logPayload = {
      requestId,
      status,
      code,
      ...context,
      err: exception instanceof Error ? exception : new Error(String(exception)),
    };

    if (logLevel === 'error') {
      this.logger.error(logPayload, message);

      // Only server faults. A 404 or a failed login is the system working,
      // and an alert channel that carries them is one nobody reads.
      //
      // The request id is the tag that matters: it is the one value the
      // client was given, so "it broke and it said req-abc123" leads straight
      // to the event. Of the error's own context only the workspace id is
      // forwarded — it is a random uuid, while the rest of that object is
      // free-form and may quote the request.
      const workspaceId = typeof context.workspaceId === 'string' ? context.workspaceId : undefined;
      reportError(exception, { requestId, code, status, workspaceId });
    } else {
      this.logger.warn(logPayload, message);
    }

    void reply.status(status).send({
      error: {
        code,
        message,
        // The one internal value we do return. It is a random id, it reveals
        // nothing, and it is what turns "it broke" into a searchable incident.
        requestId,
      },
    });
  }

  private classify(exception: unknown): {
    status: number;
    code: string;
    message: string;
    logLevel: 'warn' | 'error';
    context: Record<string, unknown>;
  } {
    // Our own errors carry a vetted public message.
    if (isAppError(exception)) {
      return {
        status: exception.status,
        code: exception.code,
        message: exception.publicMessage,
        logLevel: exception.status >= 500 ? 'error' : 'warn',
        context: exception.context,
      };
    }

    // Nest's own exceptions (thrown by pipes, guards, the router). Safe to
    // forward for client errors; 5xx is still flattened.
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status < 500) {
        const response = exception.getResponse();
        const raw =
          typeof response === 'string'
            ? response
            : ((response as { message?: unknown }).message ?? exception.message);
        return {
          status,
          code: this.codeForStatus(status),
          message: this.stringifyMessage(raw) ?? exception.message,
          logLevel: 'warn',
          context: {},
        };
      }
    }

    // Everything else. Deliberately opaque.
    return {
      status: 500,
      code: 'INTERNAL',
      message: 'Something went wrong on our side.',
      logLevel: 'error',
      context: {},
    };
  }

  /**
   * Narrow an unknown message to a safe string.
   *
   * Nest's validation pipe yields a string array; other throwers yield a
   * string. Anything else — an object, a class instance — is discarded rather
   * than coerced, because `String(obj)` produces "[object Object]" at best and
   * leaks internal shape at worst.
   */
  private stringifyMessage(value: unknown): string | null {
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return value.join('; ');
    }
    return null;
  }

  private codeForStatus(status: number): string {
    switch (status) {
      case 400:
        return 'VALIDATION_FAILED';
      case 401:
        return 'UNAUTHENTICATED';
      case 403:
        return 'FORBIDDEN';
      case 404:
        return 'NOT_FOUND';
      case 409:
        return 'CONFLICT';
      case 413:
        return 'PAYLOAD_TOO_LARGE';
      case 422:
        return 'UNPROCESSABLE';
      case 429:
        return 'RATE_LIMITED';
      default:
        return 'BAD_REQUEST';
    }
  }
}
