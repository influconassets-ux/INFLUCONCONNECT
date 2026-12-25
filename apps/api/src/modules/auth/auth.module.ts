import { Module } from '@nestjs/common';

import { AuthController } from './auth.controller';
import { SessionService } from './session.service';
import { DatabaseModule } from '../database/database.module';
import { RateLimitModule } from '../rate-limit/rate-limit.module';

/**
 * Authentication.
 *
 * The guards themselves are registered globally in AppModule; this module
 * owns the services they depend on, so SessionService must be exported.
 */
@Module({
  imports: [DatabaseModule, RateLimitModule],
  controllers: [AuthController],
  providers: [SessionService],
  exports: [SessionService],
})
export class AuthModule {}
