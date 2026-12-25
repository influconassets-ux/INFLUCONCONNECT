import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';

import { AppConfigService } from '../config/app-config.service';

/**
 * The Redis connection.
 *
 * One client for rate limiting and ordinary keys; BullMQ gets its own
 * connections, because it holds blocking commands open and would otherwise
 * stall every other caller sharing the socket.
 *
 * `maxRetriesPerRequest: null` is required by BullMQ and deliberate here too:
 * a command that fails because Redis is reconnecting should surface as an
 * error the caller handles, not vanish into a silent retry loop.
 */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  readonly client: Redis;

  constructor(private readonly config: AppConfigService) {
    this.client = this.connect('influcon-api');
  }

  /**
   * A fresh connection, for a caller that needs one of its own.
   *
   * BullMQ queues must not share a client with request-path code.
   */
  connect(name: string): Redis {
    const { url, tls } = this.config.redis();

    const client = new Redis(url, {
      connectionName: name,
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      // Fail fast rather than queueing commands against a dead server: a
      // buffered command that runs minutes later is worse than an error.
      enableOfflineQueue: false,
      connectTimeout: 5_000,
      ...(tls ? { tls: {} } : {}),
    });

    client.on('error', (error: Error) => {
      // Logged, not thrown: ioredis reconnects, and an unhandled error event
      // on a socket blip would take the process down.
      this.logger.error({ err: error, name }, 'Redis connection error');
    });

    return client;
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.client.ping()) === 'PONG';
    } catch (error) {
      this.logger.error({ err: error }, 'Redis ping failed');
      return false;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.client.quit().catch(() => this.client.disconnect());
  }
}
