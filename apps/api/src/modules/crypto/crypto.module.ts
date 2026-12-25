import { Global, Module } from '@nestjs/common';

import { EncryptionService } from './encryption.service';
import { HashService } from './hash.service';

/**
 * Cryptographic services, global because secrets are handled in many places
 * and each should use the same key ring and the same pepper.
 */
@Global()
@Module({
  providers: [EncryptionService, HashService],
  exports: [EncryptionService, HashService],
})
export class CryptoModule {}
