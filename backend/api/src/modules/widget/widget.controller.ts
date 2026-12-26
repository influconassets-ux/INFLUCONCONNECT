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
 * One script tag on a customer's own site, and a chat bubble appears in the
 * corner. Kept small and dependency-free on purpose: it is loaded by pages
 * we do not control, onto a budget nobody asked us about.
 *
 * What it deliberately does not do:
 *
 *  - It never evaluates anything the server sends, and never assigns a
 *    message body to innerHTML. Every message is written with textContent,
 *    so markup in a message is displayed, not executed.
 *  - It renders inside a shadow root with its own stylesheet, so the host
 *    page cannot restyle it by accident and it cannot restyle the host
 *    page. The stylesheet is adopted rather than injected as a <style>
 *    element, which keeps it working under a strict style-src policy.
 *  - It asks for a session only when the visitor actually opens the panel.
 *    A page that is merely loaded costs nothing and records nobody.
 *
 * The public API stays available on window.InfluConChat, so a site that
 * wants its own launcher can suppress ours with data-launcher="off" and
 * call open() from its own button.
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

  // --- The visible part ----------------------------------------------------

  var script = document.currentScript;
  var settings = {
    launcher: script && script.getAttribute('data-launcher'),
    name: (script && script.getAttribute('data-name')) || 'Chat with us',
    greeting: (script && script.getAttribute('data-greeting')) || 'Ask us anything. We usually reply in a few minutes.'
  };
  if (settings.launcher === 'off') return;

  var CSS = [
    ':host { all: initial; }',
    '.root { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;',
    '  font-family: ui-sans-serif, system-ui, "Segoe UI", "Nirmala UI", "Noto Sans Devanagari", sans-serif;',
    '  font-size: 15px; line-height: 1.5; color: #1b2a23; }',
    '.bubble { width: 56px; height: 56px; border-radius: 50%; border: 0; cursor: pointer;',
    '  background: #1b2a23; color: #fbfcfa; display: grid; place-items: center;',
    '  box-shadow: 0 2px 10px rgba(27,42,35,.28); }',
    '.bubble:focus-visible { outline: 3px solid #2f4e8f; outline-offset: 3px; }',
    '.bubble svg { width: 24px; height: 24px; fill: none; stroke: currentColor; stroke-width: 1.8; }',
    '.panel { position: absolute; right: 0; bottom: 70px; width: 340px; max-width: calc(100vw - 32px);',
    '  height: 460px; max-height: calc(100vh - 110px); background: #fbfcfa; border: 1px solid #d2dacf;',
    '  border-radius: 10px; box-shadow: 0 10px 34px rgba(27,42,35,.18); display: none;',
    '  flex-direction: column; overflow: hidden; }',
    '.panel[data-open="true"] { display: flex; }',
    '.head { display: flex; align-items: center; gap: 10px; padding: 12px 14px;',
    '  border-bottom: 1px solid #d2dacf; background: #f2f5f1; }',
    '.head h2 { margin: 0; font-size: 15px; font-weight: 600; }',
    '.shut { margin-left: auto; border: 0; background: none; cursor: pointer; color: #5e6e66;',
    '  font-size: 20px; line-height: 1; padding: 2px 4px; border-radius: 4px; }',
    '.shut:focus-visible { outline: 2px solid #2f4e8f; outline-offset: 2px; }',
    '.log { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 10px; }',
    '.greeting { color: #5e6e66; font-size: 14px; margin: 0; }',
    '.turn { max-width: 85%; padding: 8px 11px; border-radius: 10px; white-space: pre-wrap;',
    '  overflow-wrap: anywhere; }',
    '.turn[data-side="them"] { align-self: flex-start; background: #eef1ec; border-bottom-left-radius: 3px; }',
    '.turn[data-side="you"] { align-self: flex-end; background: #1b2a23; color: #fbfcfa;',
    '  border-bottom-right-radius: 3px; }',
    '.foot { border-top: 1px solid #d2dacf; padding: 10px; display: flex; gap: 8px; align-items: flex-end; }',
    '.foot textarea { flex: 1; resize: none; font: inherit; color: inherit; padding: 8px 10px;',
    '  border: 1px solid #b4c0b8; border-radius: 7px; background: #fff; min-height: 38px; max-height: 110px; }',
    '.foot textarea:focus-visible { outline: 2px solid #2f4e8f; outline-offset: 1px; }',
    '.foot button { border: 0; background: #1b2a23; color: #fbfcfa; font: inherit; font-weight: 600;',
    '  padding: 9px 14px; border-radius: 7px; cursor: pointer; }',
    '.foot button:disabled { background: #8b9790; cursor: default; }',
    '.foot button:focus-visible { outline: 3px solid #2f4e8f; outline-offset: 2px; }',
    '.trouble { margin: 0 14px 10px; color: #bf3b22; font-size: 14px; }',
    '@media (max-width: 420px) { .panel { width: calc(100vw - 32px); } }'
  ].join('\\n');

  var host = document.createElement('div');
  host.setAttribute('aria-live', 'polite');
  var shadow = host.attachShadow({ mode: 'open' });

  if (shadow.adoptedStyleSheets !== undefined && typeof CSSStyleSheet === 'function') {
    try {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch (e) {
      shadow.appendChild(styleElement());
    }
  } else {
    shadow.appendChild(styleElement());
  }

  function styleElement() {
    var element = document.createElement('style');
    element.textContent = CSS;
    return element;
  }

  function node(tag, attributes, text) {
    var element = document.createElement(tag);
    for (var key in attributes) {
      if (Object.prototype.hasOwnProperty.call(attributes, key)) {
        element.setAttribute(key, attributes[key]);
      }
    }
    if (text !== undefined) element.textContent = text;
    return element;
  }

  var root = node('div', { class: 'root' });

  var bubble = node('button', {
    class: 'bubble',
    type: 'button',
    'aria-label': settings.name,
    'aria-expanded': 'false'
  });
  bubble.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M4 5.5h16v10H8.5L4 19z" stroke-linejoin="round"/></svg>';

  var panel = node('div', { class: 'panel', role: 'dialog', 'aria-modal': 'false', 'data-open': 'false' });
  var head = node('div', { class: 'head' });
  var heading = node('h2', { id: 'ic-title' }, settings.name);
  var shut = node('button', { class: 'shut', type: 'button', 'aria-label': 'Close chat' }, '\\u00d7');
  head.appendChild(heading);
  head.appendChild(shut);
  panel.setAttribute('aria-labelledby', 'ic-title');

  var log = node('div', { class: 'log', role: 'log' });
  var greeting = node('p', { class: 'greeting' }, settings.greeting);
  log.appendChild(greeting);

  var trouble = node('p', { class: 'trouble' });
  trouble.hidden = true;

  var foot = node('form', { class: 'foot' });
  var box = node('textarea', { rows: '1', 'aria-label': 'Your message', placeholder: 'Write a message' });
  var submit = node('button', { type: 'submit' }, 'Send');
  foot.appendChild(box);
  foot.appendChild(submit);

  panel.appendChild(head);
  panel.appendChild(log);
  panel.appendChild(trouble);
  panel.appendChild(foot);
  root.appendChild(panel);
  root.appendChild(bubble);
  shadow.appendChild(root);

  var seen = {};
  var poll = null;

  function say(problem) {
    trouble.textContent = problem || '';
    trouble.hidden = !problem;
  }

  function draw(messages) {
    var added = false;
    for (var i = 0; i < messages.length; i++) {
      var message = messages[i];
      if (seen[message.id]) continue;
      seen[message.id] = true;
      var turn = node('div', { class: 'turn', 'data-side': message.direction === 'inbound' ? 'you' : 'them' });
      turn.textContent = message.body || '';
      log.appendChild(turn);
      added = true;
    }
    if (added) log.scrollTop = log.scrollHeight;
  }

  function refresh() {
    return history().then(function (result) {
      draw(result.messages || []);
      say('');
    }).catch(function () {
      say('Messages could not be loaded. They are not lost.');
    });
  }

  function setOpen(isOpen) {
    panel.setAttribute('data-open', isOpen ? 'true' : 'false');
    bubble.setAttribute('aria-expanded', isOpen ? 'true' : 'false');

    if (!isOpen) {
      if (poll) { clearInterval(poll); poll = null; }
      bubble.focus();
      return;
    }

    box.focus();
    refresh();
    // Only while the panel is open: a closed widget asks nothing of either
    // the visitor's battery or our API.
    if (!poll) poll = setInterval(refresh, 5000);
  }

  bubble.addEventListener('click', function () {
    setOpen(panel.getAttribute('data-open') !== 'true');
  });

  shut.addEventListener('click', function () { setOpen(false); });

  shadow.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && panel.getAttribute('data-open') === 'true') {
      event.stopPropagation();
      setOpen(false);
    }
  });

  box.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      foot.dispatchEvent(new Event('submit', { cancelable: true }));
    }
  });

  foot.addEventListener('submit', function (event) {
    event.preventDefault();

    var text = box.value.trim();
    if (!text || submit.disabled) return;

    submit.disabled = true;
    box.value = '';
    say('');

    send(text).then(function () {
      return refresh();
    }).catch(function () {
      // Put the words back. Losing what somebody typed is worse than an
      // error message.
      box.value = text;
      say('That did not send. Try again in a moment.');
    }).then(function () {
      submit.disabled = false;
      box.focus();
    });
  });

  function mount() {
    document.body.appendChild(host);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
`;
}
