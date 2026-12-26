import { Module } from '@nestjs/common';

import { ChannelsModule } from '../channels/channels.module';
import { CryptoModule } from '../crypto/crypto.module';
import { DatabaseModule } from '../database/database.module';
import { InboxEventsModule } from '../inbox/inbox-events.module';
import { IngestService } from './ingest.service';
import { OutboundService } from './outbound.service';
import { QueueModule } from '../queue/queue.module';

/**
 * Message ingest and outbound queueing. No controller: the inbox (1.3) and
 * the webhooks are its callers.
 */
@Module({
  imports: [ChannelsModule, CryptoModule, DatabaseModule, QueueModule, InboxEventsModule],
  providers: [IngestService, OutboundService],
  exports: [IngestService, OutboundService],
})
export class MessagingModule {}
