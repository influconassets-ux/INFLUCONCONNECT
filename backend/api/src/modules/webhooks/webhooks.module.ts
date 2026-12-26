import { Module } from '@nestjs/common';

import { DatabaseModule } from '../database/database.module';
import { MessagingModule } from '../messaging/messaging.module';
import { MetaWebhookController } from './meta.controller';
import { SignatureService } from './signature.service';
import { TelegramWebhookController } from './telegram.controller';
import { WebhookLedgerService } from './webhook-ledger.service';

@Module({
  imports: [DatabaseModule, MessagingModule],
  controllers: [MetaWebhookController, TelegramWebhookController],
  providers: [SignatureService, WebhookLedgerService],
  exports: [SignatureService],
})
export class WebhooksModule {}
