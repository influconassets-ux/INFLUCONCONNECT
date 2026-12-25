import { Module } from '@nestjs/common';

import { DatabaseModule } from '../database/database.module';
import { MessagingModule } from '../messaging/messaging.module';
import { RedisModule } from '../redis/redis.module';
import { AlertService } from './alert.service';
import { DraftService } from './draft.service';
import { InboxController } from './inbox.controller';
import { InboxEventsService } from './inbox-events.service';
import { InboxService } from './inbox.service';

/**
 * Work package 1.3: the team inbox.
 *
 * Exports the services the worker's sweep and future packages need —
 * releasing a takeover and raising an alert must happen in exactly one
 * place, or the automatic path and the manual one will drift.
 */
@Module({
  imports: [DatabaseModule, RedisModule, MessagingModule],
  controllers: [InboxController],
  providers: [InboxService, DraftService, AlertService, InboxEventsService],
  exports: [InboxService, DraftService, AlertService, InboxEventsService],
})
export class InboxModule {}
