import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';

import { validationFailed, type TenantContext } from '@influcon/shared';

import { AgentService, type AgentView, type QaRunView } from './agent.service';
import { KnowledgeService, type SourceSummary } from './knowledge.service';
import { RequirePermissions } from '../auth/permissions.guard';
import { currentRequestContext } from '../../common/request-context';

/**
 * Knowledge and the assistant (work package 1.4).
 *
 * The permission split is the product rule, not an implementation detail:
 *
 *  - reading content and the unanswered list needs `conversation:read`, so
 *    a staff member can see what the assistant knows and why it could not
 *    answer;
 *  - adding, approving and rejecting content needs `knowledge:write`;
 *  - changing how the assistant behaves, and running its test, needs
 *    `agent:configure`.
 *
 * Approving content is the most consequential thing an owner does here: it
 * is the moment a sentence becomes something a machine may say to a
 * customer unsupervised. Every one of these actions is in the audit log.
 */

const textSchema = z.object({
  title: z.string().trim().min(1).max(300),
  text: z.string().min(1),
  kind: z.enum(['faq', 'document']).default('faq'),
});

const urlSchema = z.object({
  url: z.string().trim().min(8).max(2_000),
  title: z.string().trim().max(300).optional(),
});

const siteSchema = z.object({ url: z.string().trim().min(4).max(2_000) });

const rejectSchema = z.object({ reason: z.string().trim().min(1).max(500) });

const settingsSchema = z.object({
  tone: z.string().trim().max(500).optional(),
  systemRules: z.string().trim().max(4_000).optional(),
  mode: z.enum(['draft_only', 'auto_send']).optional(),
  confidenceLimit: z.coerce.number().min(0).max(1).optional(),
  maxReplyChars: z.coerce.number().int().min(200).max(4_000).optional(),
  primaryModel: z.string().trim().max(120).nullable().optional(),
  backupModel: z.string().trim().max(120).nullable().optional(),
});

const runSchema = z.object({
  questions: z.array(z.string().trim().min(1).max(1_000)).min(1).max(500),
  requiredCount: z.coerce.number().int().min(5).max(500).optional(),
  passMark: z.coerce.number().min(0.5).max(1).optional(),
});

const judgeSchema = z.object({
  verdict: z.enum(['good', 'wrong', 'unsafe']),
  comment: z.string().trim().max(1_000).optional(),
});

const answerSchema = z.object({ answer: z.string().trim().min(1).max(4_000) });

const idSchema = z.string().uuid();

@Controller()
export class KnowledgeController {
  constructor(
    private readonly knowledge: KnowledgeService,
    private readonly agent: AgentService,
  ) {}

  // --- Content ---------------------------------------------------------------

  @Get('knowledge/sources')
  @RequirePermissions('conversation:read')
  async sources(): Promise<{ sources: SourceSummary[] }> {
    return { sources: await this.knowledge.list() };
  }

  @Get('knowledge/sources/:id/passages')
  @RequirePermissions('conversation:read')
  async passages(
    @Param('id') id: string,
  ): Promise<{ passages: { ordinal: number; content: string; locator: string | null }[] }> {
    return { passages: await this.knowledge.passages(parse(idSchema, id)) };
  }

  @Post('knowledge/text')
  @RequirePermissions('knowledge:write')
  async addText(@Body() body: unknown): Promise<{ id: string; chunks: number }> {
    const input = parse(textSchema, body);
    // zod's default is applied on output, but the inferred input type still
    // allows undefined; spelling it out keeps the service's contract honest.
    return this.knowledge.addText(tenant(), { ...input, kind: input.kind ?? 'faq' });
  }

  /**
   * Read a page from the business's own website.
   *
   * Owners only. The fetch happens from inside our network against an
   * address somebody typed. `fetch-guard.ts` refuses private and
   * link-local addresses and checks every redirect hop, but the smallest
   * set of people who can aim it anywhere is still the right one.
   */
  @Post('knowledge/url')
  @RequirePermissions('agent:configure')
  async addUrl(@Body() body: unknown): Promise<{ id: string; chunks: number }> {
    const input = parse(urlSchema, body);
    return this.knowledge.addUrl(tenant(), input);
  }

  /**
   * Which pages of a business's website are worth reading.
   *
   * Owners only, like addUrl and for the same reason: it makes a request
   * from inside our network to an address somebody typed.
   */
  @Post('knowledge/site')
  @RequirePermissions('agent:configure')
  async discoverSite(
    @Body() body: unknown,
  ): Promise<{ origin: string; pages: { url: string; title: string }[] }> {
    return this.knowledge.discoverSite(parse(siteSchema, body));
  }

  @Post('knowledge/sources/:id/approve')
  @RequirePermissions('knowledge:write')
  async approve(@Param('id') id: string): Promise<{ ok: true }> {
    await this.knowledge.approve(tenant(), parse(idSchema, id));
    return { ok: true };
  }

  @Post('knowledge/sources/:id/reject')
  @RequirePermissions('knowledge:write')
  async reject(@Param('id') id: string, @Body() body: unknown): Promise<{ ok: true }> {
    const input = parse(rejectSchema, body);
    await this.knowledge.reject(tenant(), parse(idSchema, id), input.reason);
    return { ok: true };
  }

  @Delete('knowledge/sources/:id')
  @RequirePermissions('knowledge:write')
  async archive(@Param('id') id: string): Promise<{ ok: true }> {
    await this.knowledge.archive(tenant(), parse(idSchema, id));
    return { ok: true };
  }

  // --- Questions nobody could answer (AI-08) ----------------------------------

  @Get('knowledge/unanswered')
  @RequirePermissions('conversation:read')
  async unanswered(): Promise<{
    questions: {
      id: string;
      question: string;
      language: string;
      occurrences: number;
      lastSeenAt: Date;
      conversationId: string | null;
    }[];
  }> {
    return { questions: await this.knowledge.unanswered() };
  }

  @Post('knowledge/unanswered/:id/answer')
  @RequirePermissions('knowledge:write')
  async answerUnanswered(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ id: string; chunks: number }> {
    const input = parse(answerSchema, body);
    return this.knowledge.answerUnanswered(tenant(), parse(idSchema, id), input.answer);
  }

  // --- The assistant's settings -----------------------------------------------

  @Get('agent')
  @RequirePermissions('conversation:read')
  async readAgent(): Promise<AgentView> {
    return this.agent.read(tenant());
  }

  @Patch('agent')
  @RequirePermissions('agent:configure')
  async updateAgent(@Body() body: unknown): Promise<AgentView> {
    const input = parse(settingsSchema, body);
    return this.agent.update(tenant(), input);
  }

  // --- The 50-question test (AI-07) --------------------------------------------

  @Get('agent/test')
  @RequirePermissions('conversation:read')
  async latestRun(): Promise<{ run: QaRunView | null }> {
    return { run: await this.agent.latestRun(tenant()) };
  }

  @Post('agent/test')
  @RequirePermissions('agent:configure')
  async startRun(@Body() body: unknown): Promise<QaRunView> {
    const input = parse(runSchema, body);
    return this.agent.startRun(tenant(), input.questions, {
      ...(input.requiredCount !== undefined ? { requiredCount: input.requiredCount } : {}),
      ...(input.passMark !== undefined ? { passMark: input.passMark } : {}),
    });
  }

  @Get('agent/test/:id')
  @RequirePermissions('conversation:read')
  async run(@Param('id') id: string): Promise<QaRunView> {
    return this.agent.readRun(tenant(), parse(idSchema, id));
  }

  @Get('agent/test/:id/items')
  @RequirePermissions('conversation:read')
  async runItems(
    @Param('id') id: string,
  ): Promise<{ items: Awaited<ReturnType<AgentService['items']>> }> {
    return { items: await this.agent.items(tenant(), parse(idSchema, id)) };
  }

  @Post('agent/test/items/:id/judge')
  @RequirePermissions('agent:configure')
  async judge(@Param('id') id: string, @Body() body: unknown): Promise<{ ok: true }> {
    const input = parse(judgeSchema, body);
    await this.agent.judge(tenant(), parse(idSchema, id), input.verdict, input.comment);
    return { ok: true };
  }

  @Post('agent/test/:id/finish')
  @RequirePermissions('agent:configure')
  async finish(@Param('id') id: string): Promise<QaRunView> {
    return this.agent.finishRun(tenant(), parse(idSchema, id));
  }

  @Post('agent/test/:id/abandon')
  @RequirePermissions('agent:configure')
  async abandon(@Param('id') id: string): Promise<{ ok: true }> {
    await this.agent.abandonRun(tenant(), parse(idSchema, id));
    return { ok: true };
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    // The message names the field and nothing else: a validation error is
    // not a place to describe our internals.
    const issue = result.error.issues[0];
    throw validationFailed(
      issue?.path.length
        ? `That ${issue.path.join('.')} is not something we can use.`
        : 'That request could not be read.',
    );
  }
  return result.data;
}

function tenant(): TenantContext {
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
