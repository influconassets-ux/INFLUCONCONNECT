import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';

import { validationFailed, type TenantContext } from '@influcon/shared';

import {
  CustomersService,
  type ProvisionedWorkspace,
  type WorkspaceSummary,
} from './customers.service';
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

const idSchema = z.string().uuid();

const statusSchema = z.object({
  status: z.enum(['active', 'suspended', 'closed']),
});

const resetSchema = z.object({
  workspaceId: z.string().uuid(),
  ownerEmail: z.string().trim().email().max(320),
});

@Controller('console/customers')
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  /** The platform register: who exists and whether they are using it. */
  @Get()
  @RequirePermissions('workspace:provision')
  async list(): Promise<{ workspaces: WorkspaceSummary[] }> {
    return { workspaces: await this.customers.listWorkspaces() };
  }

  /** Create a business and the login InfluCon hands over to it. */
  @Post()
  @RequirePermissions('workspace:provision')
  async provision(@Body() body: unknown): Promise<ProvisionedWorkspace> {
    return this.customers.provision(context(), parse(provisionSchema, body));
  }

  /**
   * Suspend a customer, let them back in, or close the account.
   *
   * The lever for non-payment. It is not a delete and there is no route
   * here that is: a customer's conversations are theirs.
   */
  @Post(':id/status')
  @RequirePermissions('workspace:provision')
  async setStatus(@Param('id') id: string, @Body() body: unknown): Promise<{ status: string }> {
    const input = parse(statusSchema, body);
    await this.customers.setStatus(context(), parse(idSchema, id), input.status);
    return { status: input.status };
  }

  /** Issue a new first password for an owner who cannot get in. */
  @Post('reset-owner')
  @RequirePermissions('workspace:provision')
  async resetOwner(@Body() body: unknown): Promise<{ temporaryPassword: string }> {
    const input = parse(resetSchema, body);
    return this.customers.resetOwnerPassword(context(), input.workspaceId, input.ownerEmail);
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
