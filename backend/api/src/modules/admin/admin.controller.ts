import { Body, Controller, Get, Post } from '@nestjs/common';
import { z } from 'zod';

import { validationFailed, type TenantContext } from '@influcon/shared';

import { AdminService, type ProvisionedWorkspace, type WorkspaceSummary } from './admin.service';
import { RequirePermissions } from '../auth/permissions.guard';
import { currentRequestContext } from '../../common/request-context';

/**
 * InfluCon's own screen (requirement IN-04).
 *
 * Every route requires `workspace:provision`, which the permission matrix
 * grants to `influcon_admin` outright and to nobody else — not to an owner,
 * however senior, and not under a support grant. An owner cannot create
 * another business, and an InfluCon operator cannot read this one's
 * conversations; the two capabilities never meet.
 *
 * The one thing on this controller that is genuinely dangerous is the
 * password a new owner starts with. It is generated server-side, returned
 * once in the response to the call that created it, and is unreadable
 * afterwards — there is no route that returns it again, because after that
 * response it does not exist anywhere but the operator's screen.
 */

const provisionSchema = z.object({
  name: z.string().trim().min(2).max(200),
  ownerEmail: z.string().trim().email().max(320),
  ownerName: z.string().trim().min(2).max(200),
});

const resetSchema = z.object({
  workspaceId: z.string().uuid(),
  ownerEmail: z.string().trim().email().max(320),
});

@Controller('admin')
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  /** The platform register: who exists and whether they are using it. */
  @Get('workspaces')
  @RequirePermissions('workspace:provision')
  async list(): Promise<{ workspaces: WorkspaceSummary[] }> {
    return { workspaces: await this.admin.listWorkspaces() };
  }

  /** Create a business and the login InfluCon hands over to it. */
  @Post('workspaces')
  @RequirePermissions('workspace:provision')
  async provision(@Body() body: unknown): Promise<ProvisionedWorkspace> {
    return this.admin.provision(context(), parse(provisionSchema, body));
  }

  /** Issue a new first password for an owner who cannot get in. */
  @Post('workspaces/reset-owner')
  @RequirePermissions('workspace:provision')
  async resetOwner(@Body() body: unknown): Promise<{ temporaryPassword: string }> {
    const input = parse(resetSchema, body);
    return this.admin.resetOwnerPassword(context(), input.workspaceId, input.ownerEmail);
  }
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
    throw validationFailed(field ? `Invalid value for "${field}"` : 'Invalid request body');
  }
  return result.data;
}
