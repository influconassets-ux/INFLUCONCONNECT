import { createHash } from 'node:crypto';

import { Controller, Get, Headers, HttpCode, Logger, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { schema, sql } from '@influcon/db';
import { metaWebhookSchema, normaliseMetaWebhook } from '@influcon/providers';
import { forbidden, type TenantContext } from '@influcon/shared';
import { and, eq } from 'drizzle-orm';

import { Public } from '../auth/auth.guard';
import { DatabaseService } from '../database/database.service';
import { IngestService } from '../messaging/ingest.service';
import { SignatureService } from './signature.service';
import { currentRequestId } from '../../common/request-context';

/**
 * Meta's WhatsApp Cloud API webhook (CH-01, tasks 1.2.1 and 1.2.2).
 *
 * This endpoint is unauthenticated by necessity — Meta has no session with
 * us — so the order of operations is the security control, and it is fixed:
 *
 *   1. Verify the signature over the RAW body. Nothing is parsed first; an
 *      unsigned request is rejected before its bytes are interpreted.
 *   2. Record the delivery in the idempotency ledger. A replay stops here.
 *   3. Route by phone_number_id to a workspace, through the one SECURITY
 *      DEFINER function allowed to read `channel` unscoped. The workspace is
 *      never taken from the payload.
 *   4. Persist inside that workspace's RLS scope, then acknowledge.
 *
 * On anything we cannot interpret, the response is still 200. Meta retries a
 * non-2xx with increasing frequency and eventually disables the subscription,
 * which would take the customer's WhatsApp channel offline — so a payload we
 * do not understand is recorded, logged and acknowledged, never 500'd.
 */
@Controller('webhooks/meta')
export class MetaWebhookController {
  private readonly logger = new Logger(MetaWebhookController.name);

  constructor(
    private readonly signatures: SignatureService,
    private readonly db: DatabaseService,
    private readonly ingest: IngestService,
  ) {}

  /**
   * Subscription handshake.
   *
   * Meta GETs this once when the webhook is registered. The challenge is
   * echoed only after the verify token matches in constant time.
   */
  @Public()
  @Get()
  verify(
    @Query('hub.mode') mode: string | undefined,
    @Query('hub.verify_token') token: string | undefined,
    @Query('hub.challenge') challenge: string | undefined,
    @Res() reply: FastifyReply,
  ): void {
    if (!this.signatures.verifyMetaSubscription(mode, token) || !challenge) {
      this.logger.warn('Rejected a webhook subscription handshake');
      // A mismatch is a 403 with nothing useful in it.
      throw forbidden('Webhook handshake rejected');
    }

    // Echoed verbatim as text/plain, which is what the protocol requires:
    // a JSON-quoted string fails Meta's check. It is Meta's own nonce, and
    // the content type means a browser will never execute it.
    void reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('x-content-type-options', 'nosniff')
      .send(challenge);
  }

  @Public()
  @Post()
  @HttpCode(200)
  async receive(
    @Req() request: FastifyRequest,
    @Headers('x-hub-signature-256') signature: string | undefined,
  ): Promise<{ status: string }> {
    const rawBody = (request as { rawBody?: Buffer }).rawBody;

    if (!rawBody || rawBody.length === 0) {
      this.logger.warn('Meta webhook arrived without a raw body');
      return { status: 'ignored' };
    }

    // --- 1. Authenticity ----------------------------------------------------
    if (!this.signatures.verifyMeta(rawBody, signature)) {
      // Deliberately terse, and a 200: telling an unauthenticated caller
      // whether their signature was close is free help, and a non-2xx
      // teaches a prober that the endpoint is live and reachable.
      this.logger.warn({ bytes: rawBody.length }, 'Rejected an unsigned Meta webhook');
      return { status: 'ignored' };
    }

    // --- 2. Shape -----------------------------------------------------------
    const parsed = metaWebhookSchema.safeParse(safeJson(rawBody));
    if (!parsed.success) {
      this.logger.warn({ issues: parsed.error.issues.length }, 'Meta webhook did not parse');
      return { status: 'ignored' };
    }

    const receivedAt = new Date();
    const normalised = normaliseMetaWebhook(parsed.data, receivedAt);
    const payloadHash = createHash('sha256').update(rawBody).digest();

    // --- 3. Idempotency, routing and persistence ----------------------------
    for (const inbound of normalised.messages) {
      await this.handleOnce(
        'meta',
        inbound.externalId,
        payloadHash,
        async (ctx, channelId) => {
          await this.ingest.ingestWhatsApp(ctx, channelId, inbound);
        },
        inbound.phoneNumberId,
      );
    }

    for (const status of normalised.statuses) {
      // Status events share the message id with the send, so the ledger key
      // includes the state — otherwise 'delivered' would be swallowed as a
      // replay of 'sent'.
      await this.handleOnce(
        'meta',
        `${status.externalId}:${status.state}`,
        payloadHash,
        async (ctx) => {
          await this.ingest.applyDeliveryUpdate(ctx, status);
        },
        status.phoneNumberId,
      );
    }

    return { status: 'accepted' };
  }

  // --- Internals -------------------------------------------------------------

  /**
   * Run `work` at most once for this provider event.
   *
   * The ledger insert is the lock: a unique constraint on
   * (provider, external_id) means a concurrent redelivery inserts nothing and
   * does no work. The row is written in its own transaction and committed
   * before the work runs, so two deliveries racing cannot both proceed.
   */
  private async handleOnce(
    provider: 'meta',
    externalId: string,
    payloadHash: Buffer,
    work: (ctx: TenantContext, channelId: string) => Promise<void>,
    phoneNumberId: string,
  ): Promise<void> {
    const requestId = currentRequestId();

    const claimed = await this.db.system('webhook idempotency ledger', async (tx) => {
      const inserted = await tx
        .insert(schema.webhookEvent)
        .values({ provider, externalId, payloadHash })
        .onConflictDoNothing({
          target: [schema.webhookEvent.provider, schema.webhookEvent.externalId],
        })
        .returning({ id: schema.webhookEvent.id });

      return inserted[0]?.id ?? null;
    });

    if (!claimed) {
      this.logger.debug({ externalId }, 'Replayed webhook ignored');
      return;
    }

    // Routing: the only way across the RLS line, and it returns nothing but
    // the ids needed to scope the work.
    const route = await this.db.system('route webhook to workspace', async (tx) => {
      const result = await tx.execute<{
        channel_id: string;
        workspace_id: string;
        status: string;
      }>(sql`SELECT * FROM app_route_channel('whatsapp'::channel_type, ${phoneNumberId})`);
      return result.rows[0] ?? null;
    });

    if (!route) {
      // A number we do not host. Recorded as ignored rather than failed:
      // nothing is wrong with our system, and an alert here would fire on
      // every stray delivery from a shared Meta app.
      await this.markLedger(claimed, 'ignored', 'unknown phone_number_id');
      this.logger.warn({ externalId }, 'Webhook for an unknown WhatsApp number');
      return;
    }

    const ctx: TenantContext = {
      workspaceId: route.workspace_id,
      userId: null,
      // The platform acting on a provider's behalf, not a signed-in person.
      // Permission checks do not apply here; RLS still does.
      role: 'owner',
      hasSupportGrant: false,
      requestId,
    };

    try {
      await work(ctx, route.channel_id);
      await this.markLedger(claimed, 'processed', null);
    } catch (error) {
      // Recorded as failed and left for the sweep to retry. The response is
      // still 200, because asking Meta to redeliver would re-run the ledger
      // insert, find the row, and skip — so a retry has to come from us.
      await this.markLedger(claimed, 'failed', errorText(error));
      this.logger.error({ err: error, externalId }, 'Webhook processing failed');
    }
  }

  private async markLedger(
    id: string,
    state: 'processed' | 'failed' | 'ignored',
    lastError: string | null,
  ): Promise<void> {
    await this.db.system('webhook ledger update', async (tx) => {
      await tx
        .update(schema.webhookEvent)
        .set({
          state,
          lastError: lastError?.slice(0, 500) ?? null,
          processedAt: new Date(),
          attempts: sql`${schema.webhookEvent.attempts} + 1`,
        })
        .where(and(eq(schema.webhookEvent.id, id)));
    });
  }
}

function safeJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
