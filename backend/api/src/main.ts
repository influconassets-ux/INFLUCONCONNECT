import 'reflect-metadata';

import { Logger as NestLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { loadEnv } from '@influcon/config';

import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import { initSentry } from './common/sentry';

/**
 * API bootstrap.
 *
 * Everything in here is a deliberate default. The ones that are easy to get
 * wrong, and why they are set this way, are noted at each step.
 */
async function bootstrap(): Promise<void> {
  // Validate configuration before anything binds a port or opens a pool.
  // A service that discovers a missing secret after accepting its first
  // request has already failed.
  const env = loadEnv();

  // Before anything else can fail. An exception during startup — a bad
  // connection string, a missing migration — is exactly the one worth
  // reporting, and it is the one a reporter started later would miss.
  const reporting = initSentry(env);

  const adapter = new FastifyAdapter({
    // Cap the request body globally. Uploads go through a separate,
    // explicitly configured route; everything else stays small.
    bodyLimit: 1_048_576, // 1 MiB
    // Trust X-Forwarded-* only for the number of proxies we actually run.
    // `true` would let any client forge its own source IP and defeat
    // IP-based rate limiting. Fastify takes the hop count as a string.
    trustProxy: env.TRUSTED_PROXY_HOPS > 0 ? String(env.TRUSTED_PROXY_HOPS) : false,
    // Do not echo a request id the client chose; ours is generated and
    // validated in middleware.
    genReqId: () => crypto.randomUUID(),
    // Fastify's own logger is replaced by pino via nestjs-pino.
    logger: false,
  });

  /**
   * Keep the raw body of every request.
   *
   * Provider signatures are computed over the exact bytes sent. Verifying
   * against a re-serialised object fails on whitespace and key order, and
   * that failure is usually "fixed" by weakening the check. Nest's own
   * rawBody support is used rather than a hand-rolled content-type parser,
   * because the Fastify adapter registers its own parser at init and the two
   * collide. The 1 MiB body limit above bounds what this can buffer.
   */
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
    bufferLogs: true,
    rawBody: true,
  });

  app.useLogger(app.get(Logger));
  app.useGlobalFilters(new AllExceptionsFilter());

  // --- Security headers -----------------------------------------------------
  const helmet = (await import('@fastify/helmet')).default;
  await app.register(helmet, {
    // The API serves JSON, never markup, so the CSP can be maximally strict.
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
    // Two years, subdomains included. Only meaningful over HTTPS, which is
    // enforced by the environment schema in production.
    hsts: { maxAge: 63_072_000, includeSubDomains: true, preload: true },
    frameguard: { action: 'deny' },
    noSniff: true,
    referrerPolicy: { policy: 'no-referrer' },
    // Hide the framework banner: free reconnaissance otherwise.
    hidePoweredBy: true,
    crossOriginResourcePolicy: { policy: 'same-site' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
  });

  // --- Cookies --------------------------------------------------------------
  const cookie = (await import('@fastify/cookie')).default;
  await app.register(cookie, {
    // Cookies carry an opaque random token, not data, so there is nothing to
    // sign. Integrity comes from the server-side session row.
    parseOptions: {
      httpOnly: true,
      secure: env.SESSION_COOKIE_SECURE,
      // `strict` would break the return journey from the payment gateway and
      // from an OAuth consent screen. `lax` still blocks cross-site POSTs,
      // which is the CSRF case that matters here.
      sameSite: 'lax',
      path: '/',
    },
  });

  // --- CORS -----------------------------------------------------------------
  app.enableCors({
    // Exact origins from configuration; the schema already rejected '*'.
    origin: [...env.CORS_ALLOWED_ORIGINS],
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Request-Id', 'X-CSRF-Token'],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 600,
  });

  // --- Lifecycle ------------------------------------------------------------
  // Drain in-flight requests and close pools on SIGTERM rather than dropping
  // connections mid-booking.
  app.enableShutdownHooks();

  await app.listen({ port: env.API_PORT, host: '0.0.0.0' });

  const log = new NestLogger('Bootstrap');
  log.log(`API listening on port ${env.API_PORT} (${env.NODE_ENV})`);
  log.log(
    reporting
      ? 'Error reporting to Sentry is on.'
      : 'Error reporting is off: no SENTRY_DSN. Errors go to the log only.',
  );

  /*
   * Optionally, the job workers in this very process.
   *
   * They belong in their own process and normally live there: a slow model
   * call should not compete with a member of staff loading their inbox, and
   * a crash in one should not take the other down. This flag exists for
   * hosts whose free tier offers a web service and nothing else, where the
   * alternative is not "two processes" but "no workers at all", and no
   * workers means no AI replies.
   *
   * Loaded here rather than imported at the top so that a deployment with
   * the flag off does not pay for the module at all.
   */
  if (env.RUN_WORKERS_IN_PROCESS) {
    log.warn(
      'Running the job workers inside the API process. This is a single-host ' +
        'accommodation: the two no longer fail independently.',
    );

    const { startWorkers } =
      (await import('@influcon/worker')) as typeof import('@influcon/worker');
    const running = await startWorkers();
    log.log(`Workers started in process: ${running.queues.join(', ')}`);

    // Nest owns the signals. Draining the workers from its shutdown hook is
    // what stops a reply being abandoned half-sent when the host restarts
    // the container — which a free instance is entitled to do at any time.
    app.enableShutdownHooks();
    process.once('SIGTERM', () => void running.stop());
    process.once('SIGINT', () => void running.stop());
  }
}

bootstrap().catch((error: unknown) => {
  // The logger may not exist yet, so this goes straight to stderr.
  console.error('Failed to start API:', error instanceof Error ? error.message : error);
  process.exit(1);
});
