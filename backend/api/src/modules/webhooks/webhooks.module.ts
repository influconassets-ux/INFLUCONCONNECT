import { Module } from '@nestjs/common';

import { DatabaseModule } from '../database/database.module';
import { MessagingModule } from '../messaging/messaging.module';
import { MetaWebhookController } from './meta.controller';
import { SignatureService } from './signature.service';

@Module({
  imports: [DatabaseModule, MessagingModule],
  controllers: [MetaWebhookController],
  providers: [SignatureService],
  exports: [SignatureService],
})
export class WebhooksModule {}
