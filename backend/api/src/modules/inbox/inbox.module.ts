import { Module } from '@nestjs/common';

import { DatabaseModule } from '../database/database.module';
import { MessagingModule } from '../messaging/messaging.module';
import { RedisModule } from '../redis/redis.module';
import { AlertService } from './alert.service';
import { DraftService } from './draft.service';
import { InboxController } from './inbox.controller';
import { InboxEventsModule } from './inbox-events.module';
import { InboxService } from './inbox.service';

/**
 * Work package 1.3: the team inbox.
 *
 * Exports the services the worker's sweep and future packages need —
 * releasing a takeover and raising an alert must happen in exactly one
 * place, or the automatic path and the manual one will drift.
 */
@Module({
  imports: [DatabaseModule, RedisModule, MessagingModule, InboxEventsModule],
  controllers: [InboxController],
  providers: [InboxService, DraftService, AlertService],
  exports: [InboxService, DraftService, AlertService, InboxEventsModule],
})
export class InboxModule {}
