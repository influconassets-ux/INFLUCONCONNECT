import { Module } from '@nestjs/common';

import { InboxEventsService } from './inbox-events.service';
import { RedisModule } from '../redis/redis.module';

/**
 * The live event channel, on its own.
 *
 * It sits in a module of its own because both ends of the inbox need it
 * and they cannot import each other: InboxModule already imports
 * MessagingModule, so messaging importing InboxModule back would be a
 * cycle. The thing they actually share is a Redis publisher and nothing
 * else, which is small enough to own a module.
 */
@Module({
  imports: [RedisModule],
  providers: [InboxEventsService],
  exports: [InboxEventsService],
})
export class InboxEventsModule {}
