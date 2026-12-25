import { Global, Module } from '@nestjs/common';

import { AuditService } from './audit.service';

/**
 * Global because almost every write path has something worth recording, and
 * threading this import through every module would make it tempting to skip.
 */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
