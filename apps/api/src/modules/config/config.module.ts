import { Global, Module } from '@nestjs/common';

import { AppConfigService } from './app-config.service';

/**
 * Global so that no feature module has to remember to import it. Validated
 * configuration is infrastructure, like the logger.
 */
@Global()
@Module({
  providers: [AppConfigService],
  exports: [AppConfigService],
})
export class ConfigModule {}
