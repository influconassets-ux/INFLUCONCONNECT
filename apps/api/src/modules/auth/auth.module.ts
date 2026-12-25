import { Module } from '@nestjs/common';

import { SessionService } from './session.service';

/**
 * Authentication.
 *
 * The guards themselves are registered globally in AppModule; this module
 * owns the services they depend on, so SessionService must be exported.
 */
@Module({
  providers: [SessionService],
  exports: [SessionService],
})
export class AuthModule {}
