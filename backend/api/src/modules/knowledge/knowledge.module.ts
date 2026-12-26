import { Module } from '@nestjs/common';

import { AgentService } from './agent.service';
import { KnowledgeController } from './knowledge.controller';
import { KnowledgeService } from './knowledge.service';
import { DatabaseModule } from '../database/database.module';
import { QueueModule } from '../queue/queue.module';

/**
 * Knowledge and the AI agent (work package 1.4).
 *
 * The audit module is global, so it is not imported here; the queue is not,
 * because the test run produces jobs.
 */
@Module({
  imports: [DatabaseModule, QueueModule],
  controllers: [KnowledgeController],
  providers: [KnowledgeService, AgentService],
  exports: [KnowledgeService, AgentService],
})
export class KnowledgeModule {}
