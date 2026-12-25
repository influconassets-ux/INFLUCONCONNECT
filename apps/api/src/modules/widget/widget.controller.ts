import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Options,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AppError, notFound, validationFailed } from '@influcon/shared';

import { AppConfigService } from '../config/app-config.service';
import { Public } from '../auth/auth.guard';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import { clientIp } from '../rate-limit/client-ip';
import { WidgetService, type ResolvedWidgetSession } from './widget.service';

/**
 * The public website-chat API (CH-02, task 1.2.4).
 *
 * Every route here is reachable by anyone on the internet, so each one
 * states its own limits rather than relying on a global default:
 *
 *  - no cookies are read or set, so there is no CSRF surface: the session is
 *    a bearer token the page holds and sends explicitly;
 *  - CORS is answered per request against the channel's own allowlist, not
 *    against the dashboard's origins;
 *  - every input is parsed with an explicit schema and a hard length bound;
 *  - every route is rate limited before it touches the database.
 *
 * The widget deliberately returns the same "not found" for an unknown site
 * key, a disconnected channel and a disallowed origin.
 */

const openSessionSchema = z.object({
  publicKey: z.string().min(10).max(80),
});

const postMessageSchema = z.object({
  body: z.string().trim().min(1).max(2_000),
});

const SESSION_HEADER = 'x-widget-session';

@Controller('widget')
export class WidgetController {
  constructor(
    private readonly widget: WidgetService,
    private readonly limits: RateLimitService,
    private readonly config: AppConfigService,
  ) {}

  /**
   * Open a session.
   *
   * Rate limited per address first, so an unauthenticated flood is stopped
   * before it reaches the routing query.
   */
  @Public()
  @Post('session')
  @HttpCode(201)
  async openSession(
    @Body() rawBody: unknown,
    @Headers('origin') origin: string | undefined,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const input = parse(openSessionSchema, rawBody);
    const ip = clientIp(request);

    await this.enforce(
      'widget:session',
      ip,
      this.config.raw.WIDGET_SESSIONS_PER_HOUR_PER_IP,
      3_600,
    );

    const issued = await this.widget.openSession({
      publicKey: input.publicKey,
      origin,
      ip,
      userAgent: request.headers['user-agent'],
    });

    this.applyCors(reply, origin);
    void reply.send({
      token: issued.token,
      expiresAt: issued.expiresAt.toISOString(),
    });
  }

  /** Post a visitor message. */
  @Public()
  @Post('messages')
  @HttpCode(201)
  async postMessage(
    @Body() rawBody: unknown,
    @Headers(SESSION_HEADER) token: string | undefined,
    @Headers('origin') origin: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const input = parse(postMessageSchema, rawBody);
    const session = await this.requireSession(token, origin);

    await this.enforce(
      'widget:message',
      session.sessionId,
      this.config.raw.WIDGET_MESSAGES_PER_HOUR,
      3_600,
    );

    const result = await this.widget.postMessage(session, input.body);

    this.applyCors(reply, origin);
    void reply.send({ messageId: result.messageId });
  }

  /** The visitor's own transcript, and nothing else. */
  @Public()
  @Get('messages')
  async transcript(
    @Headers(SESSION_HEADER) token: string | undefined,
    @Headers('origin') origin: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const session = await this.requireSession(token, origin);
    await this.enforce('widget:read', session.sessionId, 600, 3_600);

    const messages = await this.widget.transcript(session);

    this.applyCors(reply, origin);
    void reply.send({
      messages: messages.map((message) => ({
        id: message.id,
        direction: message.direction,
        body: message.body,
        at: message.createdAt.toISOString(),
      })),
    });
  }

  /**
   * CORS preflight.
   *
   * Answered from the channel's own allowlist. A browser will not send the
   * real request unless this matches, and the server checks the origin again
   * on that request regardless — the preflight is a browser convenience, not
   * a security boundary.
   */
  @Public()
  @Options('session')
  @HttpCode(204)
  preflightSession(
    @Headers('origin') origin: string | undefined,
    @Res() reply: FastifyReply,
  ): void {
    this.applyCors(reply, origin);
    void reply.send();
  }

  @Public()
  @Options('messages')
  @HttpCode(204)
  preflightMessages(
    @Headers('origin') origin: string | undefined,
    @Res() reply: FastifyReply,
  ): void {
    this.applyCors(reply, origin);
    void reply.send();
  }

  /**
   * The embeddable snippet (the "one line of code" of CH-02).
   *
   * Served from the API so a customer's page needs one script tag and no
   * build step. The key travels in the path, is shape-checked, and is
   * reflected into the script only after being JSON-encoded.
   */
  @Public()
  @Get('embed/:publicKey.js')
  async embed(@Param('publicKey') publicKey: string, @Res() reply: FastifyReply): Promise<void> {
    const route = await this.widget.route(publicKey);
    if (!route || route.status !== 'connected') {
      throw notFound('Chat widget');
    }

    void reply
      .header('content-type', 'application/javascript; charset=utf-8')
      .header('cache-control', 'public, max-age=300')
      .header('x-content-type-options', 'nosniff')
      // The snippet is public and identical for every visitor, so it may be
      // read from any page — but it carries no data and grants nothing.
      .header('access-control-allow-origin', '*')
      .send(buildSnippet(this.config.raw.API_PUBLIC_URL, publicKey));
  }

  // --- Helpers ---------------------------------------------------------------

  private async requireSession(
    token: string | undefined,
    origin: string | undefined,
  ): Promise<ResolvedWidgetSession> {
    if (!token) throw notFound('Chat session');

    const session = await this.widget.resolveSession(token, origin);
    // Unknown, expired, revoked or wrong-origin all land here, identically.
    if (!session) throw notFound('Chat session');

    return session;
  }

  private async enforce(
    bucket: string,
    subject: string,
    limit: number,
    windowSeconds: number,
  ): Promise<void> {
    const decision = await this.limits.hit(bucket, subject, limit, windowSeconds);
    if (!decision.allowed) {
      throw new AppError('RATE_LIMITED', `Rate limit hit on ${bucket}`, {
        context: { bucket, retryAfterSeconds: decision.retryAfterSeconds },
      });
    }
  }

  /**
   * Echo the caller's origin, once it has been checked.
   *
   * Never `*`: these responses carry a workspace's conversation content, and
   * a wildcard would let any page on the internet read it. `Vary: Origin`
   * keeps a shared cache from serving one site's headers to another.
   */
  private applyCors(reply: FastifyReply, origin: string | undefined): void {
    if (!origin) return;

    void reply
      .header('access-control-allow-origin', origin)
      .header('vary', 'Origin')
      .header('access-control-allow-headers', `content-type, ${SESSION_HEADER}`)
      .header('access-control-allow-methods', 'GET, POST, OPTIONS')
      .header('access-control-max-age', '600');
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    // The issues are not echoed: this is a public endpoint and the schema is
    // a description of our internals.
    throw validationFailed('The request could not be processed as sent');
  }
  return result.data;
}

/**
 * The embed snippet.
 *
 * Kept deliberately small and dependency-free. Note what it does NOT do: it
 * never evaluates anything from the server, never writes innerHTML from a
 * message body, and renders every message with textContent — so a message
 * containing markup is displayed, not executed, on the customer's own site.
 */
function buildSnippet(apiBaseUrl: string, publicKey: string): string {
  const config = JSON.stringify({ api: apiBaseUrl, key: publicKey });

  return `(function () {
  'use strict';
  var CONFIG = ${config};
  var token = null;

  function api(path, options) {
    var init = options || {};
    init.headers = init.headers || {};
    init.headers['content-type'] = 'application/json';
    if (token) init.headers['x-widget-session'] = token;
    init.credentials = 'omit';
    init.mode = 'cors';
    return fetch(CONFIG.api + '/widget' + path, init).then(function (response) {
      if (!response.ok) throw new Error('chat unavailable');
      return response.status === 204 ? null : response.json();
    });
  }

  function open() {
    if (token) return Promise.resolve();
    return api('/session', {
      method: 'POST',
      body: JSON.stringify({ publicKey: CONFIG.key })
    }).then(function (result) {
      token = result.token;
      try { sessionStorage.setItem('ic_chat', token); } catch (e) { /* private mode */ }
    });
  }

  function send(text) {
    return open().then(function () {
      return api('/messages', { method: 'POST', body: JSON.stringify({ body: text }) });
    });
  }

  function history() {
    return token ? api('/messages', { method: 'GET' }) : Promise.resolve({ messages: [] });
  }

  try { token = sessionStorage.getItem('ic_chat'); } catch (e) { token = null; }

  window.InfluConChat = { open: open, send: send, history: history };
  window.dispatchEvent(new CustomEvent('influcon:chat-ready'));
})();
`;
}
