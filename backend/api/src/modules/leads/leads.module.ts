import { Module } from '@nestjs/common';

import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';
import { DatabaseModule } from '../database/database.module';

/**
 * The lead pipeline (work package 1.5).
 *
 * No queue import: capture is the worker's job, and nothing here produces
 * work. The audit module is global.
 */
@Module({
  imports: [DatabaseModule],
  controllers: [LeadsController],
  providers: [LeadsService],
  exports: [LeadsService],
})
export class LeadsModule {}
