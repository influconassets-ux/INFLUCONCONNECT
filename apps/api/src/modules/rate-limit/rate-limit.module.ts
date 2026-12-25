import { Global, Module } from '@nestjs/common';

import { ConfigModule } from '../config/config.module';
import { RedisModule } from '../redis/redis.module';
import { RateLimitService } from './rate-limit.service';

@Global()
@Module({
  imports: [ConfigModule, RedisModule],
  providers: [RateLimitService],
  exports: [RateLimitService],
})
export class RateLimitModule {}
