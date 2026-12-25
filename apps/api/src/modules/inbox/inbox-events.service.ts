import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Observable, Subject, filter, map } from 'rxjs';

import type Redis from 'ioredis';

import { RedisService } from '../redis/redis.service';

/**
 * Live inbox updates (task 1.3.1: "appear in one live list", PRD IN-01).
 *
 * Server-sent events rather than websockets: the inbox needs the server to
 * push and the browser only to read, which is exactly what SSE is, and it
 * survives proxies and reconnects without a protocol upgrade or a heartbeat
 * library.
 *
 * Fanned out over Redis pub/sub because more than one API process will be
 * running. A message arriving on instance A must reach a staff member whose
 * browser is connected to instance B, and an in-process event emitter would
 * silently work in development and silently fail in production.
 *
 * What travels over the channel is deliberately thin: a type, a workspace
 * and an id. No message bodies, no customer names. The browser receives the
 * nudge and re-reads through the ordinary authenticated, RLS-scoped API, so
 * the event stream can never become a way to read data the reader is not
 * allowed to see — even if a subscription were mis-scoped.
 */

export type InboxEventType =
  | 'message'
  | 'takeover'
  | 'handback'
  | 'assigned'
  | 'closed'
  | 'draft-ready'
  | 'draft-decided'
  | 'alert';

export interface InboxEvent {
  readonly type: InboxEventType;
  readonly conversationId: string;
}

interface ChannelEvent extends InboxEvent {
  readonly workspaceId: string;
}

const CHANNEL = 'inbox:events';

@Injectable()
export class InboxEventsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InboxEventsService.name);
  private readonly local = new Subject<ChannelEvent>();
  private subscriber: Redis | null = null;

  constructor(private readonly redis: RedisService) {}

  async onModuleInit(): Promise<void> {
    // A connection in subscriber mode cannot run ordinary commands, so the
    // shared client cannot be reused here.
    const subscriber = this.redis.connect('influcon-api-inbox-events');
    this.subscriber = subscriber;

    subscriber.on('message', (_channel: string, payload: string) => {
      const event = parse(payload);
      if (event) this.local.next(event);
    });

    // The shared connection options set enableOfflineQueue: false, which
    // is right for request-path commands and means SUBSCRIBE issued before
    // the socket is up fails outright. Wait for ready rather than queueing.
    await waitForReady(subscriber);
    await subscriber.subscribe(CHANNEL);
    this.logger.log('Subscribed to inbox events');
  }

  async onModuleDestroy(): Promise<void> {
    this.local.complete();
    if (this.subscriber) {
      await this.subscriber.quit().catch(() => undefined);
      this.subscriber = null;
    }
  }

  /**
   * Announce a change. Fire and forget: a dropped notification costs a
   * refresh, and making a write wait on Redis would make the inbox slower
   * and less reliable than it is without live updates at all.
   */
  publish(workspaceId: string, event: InboxEvent): void {
    const payload: ChannelEvent = { ...event, workspaceId };

    void this.redis.client.publish(CHANNEL, JSON.stringify(payload)).catch((error: unknown) => {
      this.logger.warn({ err: error }, 'Could not publish inbox event');
    });
  }

  /**
   * The stream for one workspace.
   *
   * The filter is the tenancy boundary for this transport. It is applied
   * here, on the server, from the subscriber's authenticated context — a
   * workspace id is never taken from the request.
   */
  stream(workspaceId: string): Observable<InboxEvent> {
    return this.local.pipe(
      filter((event) => event.workspaceId === workspaceId),
      map(({ type, conversationId }) => ({ type, conversationId })),
    );
  }
}

const READY_TIMEOUT_MS = 10_000;

/**
 * Resolve once the connection is usable.
 *
 * Rejecting on timeout rather than waiting forever: a boot that hangs on
 * Redis is harder to diagnose than one that fails with a reason, and the
 * orchestrator will restart the process.
 */
async function waitForReady(client: Redis): Promise<void> {
  if (client.status === 'ready') return;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Redis did not become ready for the inbox event stream'));
    }, READY_TIMEOUT_MS);

    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    function cleanup() {
      clearTimeout(timer);
      client.off('ready', onReady);
      client.off('error', onError);
    }

    client.once('ready', onReady);
    client.once('error', onError);
  });
}

function parse(payload: string): ChannelEvent | null {
  try {
    const value: unknown = JSON.parse(payload);
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as ChannelEvent).workspaceId === 'string' &&
      typeof (value as ChannelEvent).conversationId === 'string' &&
      typeof (value as ChannelEvent).type === 'string'
    ) {
      return value as ChannelEvent;
    }
  } catch {
    // Anything else on this channel is not ours.
  }
  return null;
}
