import { createHash } from 'node:crypto';

import { Controller, Headers, HttpCode, Logger, Param, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { readTelegramUpdate } from '@influcon/providers';

import { Public } from '../auth/auth.guard';
import { IngestService } from '../messaging/ingest.service';
import { SignatureService } from './signature.service';
import { WebhookLedgerService } from './webhook-ledger.service';

/**
 * Telegram's bot webhook (CH-02, task 1.2.1 for the third channel).
 *
 * Unauthenticated by necessity, like Meta's: Telegram has no session with
 * us. What stands in for one:
 *
 *  1. A secret token we chose at registration, which Telegram echoes in
 *     `X-Telegram-Bot-Api-Secret-Token` on every update. Telegram does not
 *     sign the body, so this header is the whole of the authenticity check
 *     and is compared in constant time.
 *  2. The bot id in the path. Nothing in an update says which bot received
 *     it, so the URL carries that, and it decides the workspace. It is an
 *     identifier, not a secret — the secret token is what makes the
 *     endpoint safe to know about.
 *
 * Every answer is 200, including the refusals. A non-2xx tells Telegram to
 * redeliver, and an update we have rejected on purpose is not one we want
 * back every minute; it also teaches a prober that the endpoint is live.
 */
@Controller('webhooks/telegram')
export class TelegramWebhookController {
  private readonly logger = new Logger(TelegramWebhookController.name);

  constructor(
    private readonly signatures: SignatureService,
    private readonly ledger: WebhookLedgerService,
    private readonly ingest: IngestService,
  ) {}

  @Public()
  @Post(':botId')
  @HttpCode(200)
  async receive(
    @Param('botId') botId: string,
    @Req() request: FastifyRequest,
    @Headers('x-telegram-bot-api-secret-token') secret: string | undefined,
  ): Promise<{ status: string }> {
    if (!this.signatures.verifyTelegram(secret)) {
      this.logger.warn('Rejected a Telegram update with a wrong or missing secret');
      return { status: 'ignored' };
    }

    const rawBody = (request as { rawBody?: Buffer }).rawBody;
    if (!rawBody || rawBody.length === 0) {
      return { status: 'ignored' };
    }

    const inbound = readTelegramUpdate(safeJson(rawBody));

    if (!inbound) {
      // The ordinary case, not a failure. Most updates are edits, members
      // joining, reactions — events that are not a customer writing to us.
      return { status: 'ignored' };
    }

    await this.ledger.handleOnce({
      provider: 'telegram',
      // Unique per bot, and chat ids are unique across Telegram, so this is
      // unique for us too.
      externalId: `tg:${inbound.externalId}`,
      payloadHash: createHash('sha256').update(rawBody).digest(),
      channelKind: 'telegram',
      channelExternalId: botId,
      work: async (ctx, channelId) => {
        await this.ingest.ingestTelegram(ctx, channelId, inbound);
      },
    });

    return { status: 'accepted' };
  }
}

function safeJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
}
