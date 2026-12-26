import { Module } from '@nestjs/common';

import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';
import { PlatformController } from './platform.controller';
import { PlatformService } from './platform.service';
import { CryptoModule } from '../crypto/crypto.module';
import { DatabaseModule } from '../database/database.module';
import { QueueModule } from '../queue/queue.module';

/**
 * InfluCon's own console (work package 1.1, requirement IN-04).
 *
 * Everything InfluCon does as the vendor rather than as a tenant: creating
 * customers, suspending them, seeing what is broken, seeing what was used,
 * and holding the record of who was let into whose account.
 *
 * Two services rather than one, because the two halves answer to different
 * people. Customers is account administration and writes; Platform is
 * read-only operations and never touches an account.
 *
 * CryptoModule is here to hash a first password and for nothing else — no
 * route in this module decrypts anything, and none holds a channel
 * credential. QueueModule is here because queue depth lives in Redis and
 * the health screen would be lying without it. The audit module is global.
 */
@Module({
  imports: [CryptoModule, DatabaseModule, QueueModule],
  controllers: [CustomersController, PlatformController],
  providers: [CustomersService, PlatformService],
})
export class ConsoleModule {}
