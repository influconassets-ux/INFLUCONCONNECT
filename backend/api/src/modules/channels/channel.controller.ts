import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';

import { validationFailed } from '@influcon/shared';

import { ChannelService, type ChannelView } from './channel.service';
import { RequirePermissions } from '../auth/permissions.guard';

/**
 * Channel setup (task 1.2.5: "owner can connect and see channel health").
 *
 * Every route requires `channel:manage`, which the permission matrix grants
 * to an owner outright and to an InfluCon admin only under a live support
 * grant. Staff cannot reach any of it: a channel token is the credential
 * that can send as the business, and the inbox does not need it.
 *
 * No response from this controller ever contains an access token. The
 * service returns a redacted view and there is no route that reverses it —
 * once a token is set it can be replaced, never read back.
 */

const connectWhatsAppSchema = z.object({
  phoneNumberId: z.string().min(5).max(30),
  wabaId: z.string().min(5).max(30),
  accessToken: z.string().min(20).max(1_000),
  displayName: z.string().trim().min(1).max(100).optional(),
});

const connectTelegramSchema = z.object({
  botToken: z.string().min(20).max(200),
  displayName: z.string().trim().min(1).max(100).optional(),
});

const createWidgetSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  allowedOrigins: z.array(z.string().min(5).max(255)).min(1).max(20),
});

const originsSchema = z.object({
  allowedOrigins: z.array(z.string().min(5).max(255)).min(1).max(20),
});

const rotateSchema = z.object({
  accessToken: z.string().min(20).max(1_000),
});

const idSchema = z.string().uuid();

@Controller('channels')
export class ChannelController {
  constructor(private readonly channels: ChannelService) {}

  @Get()
  @RequirePermissions('channel:manage')
  async list(): Promise<{ channels: ChannelView[] }> {
    return { channels: await this.channels.list() };
  }

  @Get(':id')
  @RequirePermissions('channel:manage')
  async get(@Param('id') id: string): Promise<ChannelView> {
    return this.channels.get(parse(idSchema, id));
  }

  /** Connect a WhatsApp number through the Cloud API (CH-01). */
  @Post('whatsapp')
  @RequirePermissions('channel:manage')
  async connectWhatsApp(@Body() body: unknown): Promise<ChannelView> {
    return this.channels.connectWhatsApp(parse(connectWhatsAppSchema, body));
  }

  /**
   * Connect a Telegram bot (CH-02).
   *
   * The body carries the token BotFather issued. It is validated against
   * Telegram, stored encrypted, and never returned.
   */
  @Post('telegram')
  @RequirePermissions('channel:manage')
  async connectTelegram(@Body() body: unknown): Promise<ChannelView> {
    return this.channels.connectTelegram(parse(connectTelegramSchema, body));
  }

  /** Create a website chat channel and its site key (CH-02). */
  @Post('widget')
  @RequirePermissions('channel:manage')
  async createWidget(@Body() body: unknown): Promise<ChannelView> {
    return this.channels.createWidget(parse(createWidgetSchema, body));
  }

  @Patch(':id/origins')
  @RequirePermissions('channel:manage')
  async setOrigins(@Param('id') id: string, @Body() body: unknown): Promise<ChannelView> {
    const input = parse(originsSchema, body);
    return this.channels.setAllowedOrigins(parse(idSchema, id), input.allowedOrigins);
  }

  /** Replace an access token. Cannot change which number the channel is. */
  @Patch(':id/credentials')
  @RequirePermissions('channel:manage')
  async rotate(@Param('id') id: string, @Body() body: unknown): Promise<ChannelView> {
    const input = parse(rotateSchema, body);
    return this.channels.rotateCredentials(parse(idSchema, id), input.accessToken);
  }

  /**
   * Try a broken Telegram channel again with the token it already holds.
   *
   * Separate from connect so that retrying cannot change which bot the
   * channel is, and so a transient failure never costs the owner a trip
   * back to BotFather.
   */
  @Post(':id/reconnect')
  @RequirePermissions('channel:manage')
  async reconnect(@Param('id') id: string): Promise<ChannelView> {
    return this.channels.reconnectTelegram(parse(idSchema, id));
  }

  /** Destroy the credentials. The row and its transcript stay. */
  @Delete(':id/credentials')
  @RequirePermissions('channel:manage')
  async disconnect(@Param('id') id: string): Promise<ChannelView> {
    return this.channels.disconnect(parse(idSchema, id));
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    // Authenticated callers get the field name, which is a genuine help and
    // tells them nothing they could not learn from the API documentation.
    const field = result.error.issues[0]?.path.join('.');
    throw validationFailed(field ? `Invalid value for "${field}"` : 'Invalid request body');
  }
  return result.data;
}
