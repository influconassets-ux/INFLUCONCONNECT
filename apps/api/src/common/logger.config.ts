import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Params } from 'nestjs-pino';

import type { Env } from '@influcon/config';

import { currentRequestId } from './request-context';

/**
 * Logging policy.
 *
 * Logs are read by people during incidents and retained for a long time, so
 * the governing rule is that personal data and credentials never enter them.
 *
 *  - Redaction is a denylist of header and body paths, applied by pino before
 *    anything is serialised.
 *  - Customer message bodies are never logged, at any level. A transcript
 *    belongs in the database behind row-level security, not in a log
 *    aggregator with a different access model.
 *  - Request bodies are not logged automatically. A handler that needs to log
 *    a field logs that field, named, having thought about it.
 *
 * Note on types: pino-http operates at the raw Node HTTP layer, below
 * Fastify, so the hooks below receive IncomingMessage and ServerResponse.
 */

/**
 * Header and property paths scrubbed from every log line.
 * Covers the obvious credentials and the ones that are easy to forget:
 * signature headers (useful to an attacker replaying a capture) and the
 * Telegram bearer secret.
 */
const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'req.headers["x-hub-signature-256"]',
  'req.headers["x-razorpay-signature"]',
  'req.headers["x-telegram-bot-api-secret-token"]',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  // Application-level fields, wherever they appear in a log object.
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.tokenHash',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.apiKey',
  '*.totpSecret',
  '*.totpSecretEnc',
  '*.credentialsEnc',
  '*.recoveryCodes',
  '*.otp',
  '*.body',
  '*.messageBody',
  '*.phone',
  '*.email',
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HEALTH_PATHS = new Set(['/health', '/health/live', '/health/ready']);

export function buildLoggerConfig(env: Env): Params {
  const isProduction = env.NODE_ENV === 'production';

  return {
    pinoHttp: {
      level: env.LOG_LEVEL,

      // Structured JSON in deployed environments; readable lines locally.
      transport: isProduction
        ? undefined
        : {
            target: 'pino-pretty',
            options: { colorize: true, singleLine: true, translateTime: 'HH:MM:ss.l' },
          },

      redact: { paths: REDACTED_PATHS, censor: '[redacted]' },

      /**
       * Correlation id.
       *
       * An inbound `x-request-id` is accepted only when it looks like a UUID.
       * Echoing arbitrary client input into every log line invites log
       * injection and forged correlation.
       */
      genReqId: (req: IncomingMessage, res: ServerResponse): string => {
        const supplied = req.headers['x-request-id'];
        const candidate = Array.isArray(supplied) ? supplied[0] : supplied;
        const id =
          typeof candidate === 'string' && UUID_PATTERN.test(candidate) ? candidate : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },

      // Only the fields we have decided are safe.
      serializers: {
        req: (req: IncomingMessage & { id?: string }) => ({
          id: req.id,
          method: req.method,
          // Path only — a query string can carry identifiers or tokens.
          path: req.url?.split('?')[0],
        }),
        res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
      },

      customProps: () => ({ requestId: currentRequestId() }),

      // Health checks would otherwise dominate the log volume.
      autoLogging: {
        ignore: (req: IncomingMessage) => HEALTH_PATHS.has(req.url?.split('?')[0] ?? ''),
      },

      customLogLevel: (_req: IncomingMessage, res: ServerResponse, error?: Error) => {
        if (error || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
    },
  };
}
