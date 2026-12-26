import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';

import { loadEnv } from '@influcon/config';

import { buildLoggerConfig } from './common/logger.config';
import { RequestContextMiddleware } from './common/request-context.middleware';
import { SessionContextInterceptor } from './common/session-context.interceptor';
import { ConsoleModule } from './modules/console/console.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { AuthGuard } from './modules/auth/auth.guard';
import { PermissionsGuard } from './modules/auth/permissions.guard';
import { ChannelsModule } from './modules/channels/channels.module';
import { ConfigModule } from './modules/config/config.module';
import { CryptoModule } from './modules/crypto/crypto.module';
import { DatabaseModule } from './modules/database/database.module';
import { HealthModule } from './modules/health/health.module';
import { InboxModule } from './modules/inbox/inbox.module';
import { KnowledgeModule } from './modules/knowledge/knowledge.module';
import { LeadsModule } from './modules/leads/leads.module';
import { MessagingModule } from './modules/messaging/messaging.module';
import { QueueModule } from './modules/queue/queue.module';
import { RateLimitModule } from './modules/rate-limit/rate-limit.module';
import { RedisModule } from './modules/redis/redis.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { WidgetModule } from './modules/widget/widget.module';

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
    AuditModule,
    AuthModule,
    HealthModule,
    RedisModule,
    RateLimitModule,
    QueueModule,
    ChannelsModule,
    MessagingModule,
    InboxModule,
    KnowledgeModule,
    LeadsModule,
    ConsoleModule,
    WebhooksModule,
    WidgetModule,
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
