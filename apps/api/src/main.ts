import 'reflect-metadata';

import { Logger as NestLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { loadEnv } from '@influcon/config';

import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/all-exceptions.filter';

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
   * Keep the raw body for webhook routes.
   *
   * Provider signatures are computed over the exact bytes sent. Verifying
   * against a re-serialised object fails on whitespace and key order, and
   * that failure is usually "fixed" by weakening the check. So the original
   * buffer is preserved here, and only for the routes that need it.
   */
  adapter
    .getInstance()
    .addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (request, body: Buffer, done) => {
        if (request.url.startsWith('/webhooks/')) {
          (request as { rawBody?: Buffer }).rawBody = body;
        }
        try {
          done(null, body.length === 0 ? {} : JSON.parse(body.toString('utf8')));
        } catch {
          // Never surface the parser's own message: it can echo payload bytes.
          done(new SyntaxError('Malformed JSON body'), undefined);
        }
      },
    );

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
    bufferLogs: true,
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

  new NestLogger('Bootstrap').log(`API listening on port ${env.API_PORT} (${env.NODE_ENV})`);
}

bootstrap().catch((error: unknown) => {
  // The logger may not exist yet, so this goes straight to stderr.
  console.error('Failed to start API:', error instanceof Error ? error.message : error);
  process.exit(1);
});
