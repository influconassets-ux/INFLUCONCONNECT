import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';

import { loadEnv } from '@influcon/config';

import { buildLoggerConfig } from './common/logger.config';
import { RequestContextMiddleware } from './common/request-context.middleware';
import { SessionContextInterceptor } from './common/session-context.interceptor';
import { AuthModule } from './modules/auth/auth.module';
import { AuthGuard } from './modules/auth/auth.guard';
import { PermissionsGuard } from './modules/auth/permissions.guard';
import { ConfigModule } from './modules/config/config.module';
import { CryptoModule } from './modules/crypto/crypto.module';
import { DatabaseModule } from './modules/database/database.module';
import { HealthModule } from './modules/health/health.module';

/**
 * Root module.
 *
 * The two globally registered guards set the posture for the whole API:
 * every route requires a session unless it says `@Public()`, and every route
 * requires the permissions it declares. Security is opt-out and visible in
 * review, rather than opt-in and easy to forget.
 *
 * Guard order matters. AuthGuard runs first and establishes who is calling;
 * PermissionsGuard then decides what they may do. Nest runs them in
 * registration order.
 */
@Module({
  imports: [
    LoggerModule.forRoot(buildLoggerConfig(loadEnv())),
    ConfigModule,
    CryptoModule,
    DatabaseModule,
    AuthModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_INTERCEPTOR, useClass: SessionContextInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Runs before the guards, so even a rejected request carries a
    // correlation id into the logs.
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
