import { Global, Module } from '@nestjs/common';

import { ConfigModule } from '../config/config.module';
import { RedisService } from './redis.service';

/**
 * Global, because a second connection pool to the same Redis buys nothing
 * and costs file descriptors.
 */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [RedisService],
  exports: [RedisService],
})
export class RedisModule {}
