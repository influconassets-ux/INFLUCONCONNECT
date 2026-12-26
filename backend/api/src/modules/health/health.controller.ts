import { Controller, Get, HttpCode, ServiceUnavailableException } from '@nestjs/common';

import { Public } from '../auth/auth.guard';
import { DatabaseService } from '../database/database.service';

/**
 * Health endpoints.
 *
 * Public, because a load balancer cannot authenticate — and therefore
 * deliberately uninformative. They report liveness and readiness, never
 * versions, hostnames, dependency URLs, pool internals or error details.
 * A health endpoint is the most-scraped route a service has, and it is a
 * common accidental source of reconnaissance.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly db: DatabaseService) {}

  /** Liveness: is the process up? Must never touch a dependency. */
  @Public()
  @Get('live')
  @HttpCode(200)
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Readiness: can this instance serve traffic?
   *
   * A failing dependency returns 503 so the load balancer takes the instance
   * out of rotation, with no detail about which dependency or why.
   */
  @Public()
  @Get('ready')
  @HttpCode(200)
  async ready(): Promise<{ status: 'ok' }> {
    const databaseUp = await this.db.ping();
    if (!databaseUp) {
      throw new ServiceUnavailableException('Not ready');
    }
    return { status: 'ok' };
  }

  @Public()
  @Get()
  @HttpCode(200)
  root(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
