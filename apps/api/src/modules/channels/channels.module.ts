import { Module } from '@nestjs/common';

import { ChannelController } from './channel.controller';
import { ChannelService } from './channel.service';
import { CryptoModule } from '../crypto/crypto.module';
import { DatabaseModule } from '../database/database.module';

@Module({
  imports: [CryptoModule, DatabaseModule],
  controllers: [ChannelController],
  providers: [ChannelService],
  exports: [ChannelService],
})
export class ChannelsModule {}
