import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';

import { LEAD_STAGES, validationFailed, type TenantContext } from '@influcon/shared';

import {
  LeadsService,
  type BoardColumn,
  type LeadView,
  type StageChangeView,
} from './leads.service';
import { RequirePermissions } from '../auth/permissions.guard';
import { currentRequestContext } from '../../common/request-context';

/**
 * The lead pipeline (work package 1.5).
 *
 * Permissions follow the same split as the rest of the product: reading the
 * board needs `conversation:read`, because a staff member who can see the
 * conversation can see the lead it became; changing it needs `lead:write`.
 * Both roles hold `lead:write`, which is deliberate — the people answering
 * customers are the people who know when a lead is booked.
 *
 * There is no route that sets a score. See the note in LeadsService.
 */

const moveSchema = z.object({
  stage: z.enum(LEAD_STAGES),
  reason: z.string().trim().min(1).max(500).optional(),
});

const assignSchema = z.object({
  /** Null hands the lead back to nobody in particular. */
  userId: z.string().uuid().nullable(),
});

const createSchema = z.object({
  contactId: z.string().uuid(),
  need: z.string().trim().min(1).max(1_000).optional(),
  source: z.string().trim().min(1).max(100).optional(),
});

const idSchema = z.string().uuid();

@Controller()
export class LeadsController {
  constructor(private readonly leads: LeadsService) {}

  @Get('leads')
  @RequirePermissions('conversation:read')
  async board(): Promise<{ columns: BoardColumn[] }> {
    return { columns: await this.leads.board() };
  }

  @Get('leads/:id')
  @RequirePermissions('conversation:read')
  async read(@Param('id') id: string): Promise<{ lead: LeadView }> {
    return { lead: await this.leads.read(parseId(id)) };
  }

  @Get('leads/:id/history')
  @RequirePermissions('conversation:read')
  async history(@Param('id') id: string): Promise<{ history: StageChangeView[] }> {
    return { history: await this.leads.history(parseId(id)) };
  }

  @Post('leads')
  @RequirePermissions('lead:write')
  async create(@Body() body: unknown): Promise<{ lead: LeadView }> {
    const input = parse(createSchema, body);
    return {
      lead: await this.leads.create(context(), {
        contactId: input.contactId,
        need: input.need ?? null,
        source: input.source ?? null,
      }),
    };
  }

  @Patch('leads/:id/stage')
  @RequirePermissions('lead:write')
  async move(@Param('id') id: string, @Body() body: unknown): Promise<{ lead: LeadView }> {
    const input = parse(moveSchema, body);
    return {
      lead: await this.leads.move(context(), parseId(id), input.stage, input.reason ?? null),
    };
  }

  @Patch('leads/:id/assignee')
  @RequirePermissions('lead:write')
  async assign(@Param('id') id: string, @Body() body: unknown): Promise<{ lead: LeadView }> {
    const input = parse(assignSchema, body);
    return { lead: await this.leads.assign(context(), parseId(id), input.userId) };
  }
}

/**
 * The tenant context for this request.
 *
 * Narrowed the same way the knowledge controller does it: the guard has
 * already established a workspace and a role, so a missing one here is a
 * routing mistake rather than something a caller can cause, and it fails
 * rather than defaulting to anything.
 */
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

function parseId(value: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw validationFailed('That is not a valid id.');
  return parsed.data;
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    // The first problem, in words, rather than a dump of the whole zod tree:
    // the dashboard shows this string directly next to the field.
    const first = parsed.error.issues[0];
    throw validationFailed(
      first
        ? `${first.path.join('.') || 'request'}: ${first.message}`
        : 'That request is not valid.',
    );
  }
  return parsed.data;
}
