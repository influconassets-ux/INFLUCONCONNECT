import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { validationFailed, type TenantContext } from '@influcon/shared';

import {
  PlatformService,
  type PlatformHealth,
  type SupportGrantRow,
  type UsageRow,
} from './platform.service';
import { RequirePermissions } from '../auth/permissions.guard';
import { currentRequestContext } from '../../common/request-context';

/**
 * Platform operations, read-mostly.
 *
 * Health sits behind `platform:health` and usage and grants behind
 * `workspace:provision`; both are InfluCon-only and neither is reachable
 * under a support grant. The split is not cosmetic — `platform:health` is
 * the one an on-call engineer needs at three in the morning, and it should
 * not come bundled with the ability to create or suspend a business.
 */

const idSchema = z.string().uuid();

/** A usage window, as a date-only string. Defaults to the current month. */
const windowSchema = z.object({
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

@Controller('console')
export class PlatformController {
  constructor(private readonly platform: PlatformService) {}

  /** What is broken right now, across every customer. */
  @Get('health')
  @RequirePermissions('platform:health')
  async health(): Promise<PlatformHealth> {
    return this.platform.health();
  }

  /** What each customer used, over a window. */
  @Get('usage')
  @RequirePermissions('workspace:provision')
  async usage(@Query() query: unknown): Promise<{ from: string; to: string; rows: UsageRow[] }> {
    const input = parse(windowSchema, query ?? {});
    const { from, to } = resolveWindow(input.from, input.to);

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      rows: await this.platform.usage(from, to),
    };
  }

  /** Who can see inside whose account. */
  @Get('support-grants')
  @RequirePermissions('workspace:provision')
  async grants(): Promise<{ grants: SupportGrantRow[] }> {
    return { grants: await this.platform.supportGrants() };
  }

  /**
   * Hand back access early.
   *
   * There is no POST that creates a grant. An owner gives access; InfluCon
   * can only give it back.
   */
  @Post('support-grants/:id/revoke')
  @RequirePermissions('workspace:provision')
  async revoke(@Param('id') id: string): Promise<{ status: string }> {
    await this.platform.revokeGrant(context(), parse(idSchema, id));
    return { status: 'ended' };
  }
}

/**
 * Turn two optional dates into a half-open window.
 *
 * Half-open — `from` inclusive, `to` exclusive — because a closed window
 * either double-counts the boundary across consecutive periods or drops it,
 * and on a usage figure somebody might bill from, both are wrong. `to` is
 * taken as the start of the day after the one given, so "to 2026-12-31"
 * means the whole of the 31st.
 *
 * The default is the current calendar month to now, in UTC. The timezone is
 * stated rather than guessed: a workspace carries its own, and once billing
 * exists this has to use it.
 */
function resolveWindow(from?: string, to?: string): { from: Date; to: Date } {
  const now = new Date();

  const start = from
    ? new Date(`${from}T00:00:00.000Z`)
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  const end = to ? new Date(new Date(`${to}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000) : now;

  if (end <= start) {
    throw validationFailed('The end of the window must come after its start');
  }

  return { from: start, to: end };
}

function context(): TenantContext {
  const ctx = currentRequestContext();

  if (!ctx?.workspaceId || !ctx.role) {
    throw validationFailed('No workspace on this request');
  }

  return {
    workspaceId: ctx.workspaceId,
    userId: ctx.userId,
    role: ctx.role,
    hasSupportGrant: ctx.hasSupportGrant,
    requestId: ctx.requestId,
  };
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join('.');
    throw validationFailed(field ? `Invalid value for "${field}"` : 'Invalid request');
  }
  return result.data;
}
