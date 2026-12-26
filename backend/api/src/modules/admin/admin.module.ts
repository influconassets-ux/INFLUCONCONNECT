import { Module } from '@nestjs/common';

import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { CryptoModule } from '../crypto/crypto.module';
import { DatabaseModule } from '../database/database.module';

/**
 * InfluCon's own operations (work package 1.1, requirement IN-04).
 *
 * CryptoModule is here for one reason: hashing the first password. Nothing
 * in this module decrypts anything, and it holds no channel credentials.
 * The audit module is global.
 */
@Module({
  imports: [CryptoModule, DatabaseModule],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule {}
