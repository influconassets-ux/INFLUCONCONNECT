import { Body, Controller, Get, Param, Patch, Post, Query, Sse } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { map } from 'rxjs';
import { z } from 'zod';

import { validationFailed, type TenantContext } from '@influcon/shared';

import { AlertService, type AlertView } from './alert.service';
import { DraftService, type DecisionResult, type DraftView } from './draft.service';
import { InboxEventsService } from './inbox-events.service';
import {
  InboxService,
  type ConversationSummaryView,
  type NoteView,
  type TranscriptMessage,
} from './inbox.service';
import { RequirePermissions } from '../auth/permissions.guard';
import { currentRequestContext } from '../../common/request-context';
import { OutboundService } from '../messaging/outbound.service';

/**
 * The team inbox API (work package 1.3).
 *
 * Every route needs `conversation:read` at least; the ones that change
 * something need the matching write permission. Staff hold all of these,
 * which is the point of the package — but the service narrows what a staff
 * member can see to unassigned conversations and their own, and row-level
 * security narrows everything to one workspace before that.
 *
 * `/inbox/events` is the live stream. It carries notifications, never
 * content: the browser is told that something changed and re-reads through
 * these same authenticated routes.
 */

const listQuerySchema = z.object({
  state: z.enum(['ai_active', 'draft_waiting', 'staff_handling', 'closed']).optional(),
  mine: z.coerce.boolean().optional(),
  unassigned: z.coerce.boolean().optional(),
  waiting: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.date().optional(),
});

const takeoverSchema = z.object({
  reason: z
    .enum([
      'customer_requested',
      'sensitive_topic',
      'low_confidence',
      'no_source',
      'refund_or_complaint',
      'safety_risk',
      'model_unavailable',
      'staff_initiated',
    ])
    .default('staff_initiated'),
});

const assignSchema = z.object({ assigneeId: z.string().uuid().nullable() });
const noteSchema = z.object({ body: z.string().trim().min(1).max(2_000) });
const replySchema = z.object({
  body: z.string().trim().min(1).max(4_000),
  idempotencyKey: z.string().min(8).max(200).optional(),
});
const sendDraftSchema = z.object({ body: z.string().trim().min(1).max(4_000).optional() });
const rejectDraftSchema = z.object({ reason: z.string().trim().max(500).optional() });
const settingsSchema = z.object({
  waitingAlertMinutes: z.number().int().min(1).max(1_440),
  staffIdleAlertMinutes: z.number().int().min(1).max(1_440),
  autoReturnToAi: z.boolean(),
  autoReturnMinutes: z.number().int().min(2).max(1_440),
});

const idSchema = z.string().uuid();

@Controller('inbox')
export class InboxController {
  constructor(
    private readonly inbox: InboxService,
    private readonly drafts: DraftService,
    private readonly alerts: AlertService,
    private readonly outbound: OutboundService,
    private readonly events: InboxEventsService,
  ) {}

  // --- Reading ---------------------------------------------------------------

  @Get('conversations')
  @RequirePermissions('conversation:read')
  async list(@Query() query: unknown): Promise<{ conversations: ConversationSummaryView[] }> {
    const filters = parse(listQuerySchema, query);
    const ctx = tenant();

    return {
      conversations: await this.inbox.list(ctx, {
        state: filters.state,
        assignedToMe: filters.mine,
        unassigned: filters.unassigned,
        waiting: filters.waiting,
        // zod applies the default; the fallback satisfies the compiler,
        // which reads the schema through its input type here.
        limit: filters.limit ?? 50,
        before: filters.before,
      }),
    };
  }

  @Get('conversations/:id/messages')
  @RequirePermissions('conversation:read')
  async transcript(
    @Param('id') id: string,
    @Query('limit') limit?: string,
  ): Promise<{
    messages: TranscriptMessage[];
    window: Awaited<ReturnType<OutboundService['windowStatus']>>;
    draft: DraftView | null;
  }> {
    const ctx = tenant();
    const conversationId = parse(idSchema, id);
    const count = limit ? parse(z.coerce.number().int().min(1).max(200), limit) : 50;

    // The compose box needs all three at once: what was said, whether free
    // text is still allowed, and whether a draft is waiting. Three round
    // trips to render one screen is how an inbox comes to feel slow.
    const [messages, window, draft] = await Promise.all([
      this.inbox.transcript(ctx, conversationId, count),
      this.outbound.windowStatus(ctx, conversationId),
      this.drafts.pending(ctx, conversationId),
    ]);

    return { messages, window, draft };
  }

  @Get('conversations/:id/notes')
  @RequirePermissions('conversation:read')
  async notes(@Param('id') id: string): Promise<{ notes: NoteView[] }> {
    return { notes: await this.inbox.notes(tenant(), parse(idSchema, id)) };
  }

  @Get('drafts')
  @RequirePermissions('draft:approve')
  async draftQueue(): Promise<{ drafts: DraftView[] }> {
    return { drafts: await this.drafts.queue(tenant()) };
  }

  @Get('alerts')
  @RequirePermissions('conversation:read')
  async openAlerts(): Promise<{ alerts: AlertView[] }> {
    return { alerts: await this.alerts.open(tenant()) };
  }

  /**
   * Live updates (IN-01).
   *
   * The workspace comes from the authenticated session, never from the
   * query string, so a subscriber cannot ask for another tenant's stream.
   */
  @Sse('events')
  @RequirePermissions('conversation:read')
  events$(): Observable<{ data: string }> {
    const ctx = tenant();

    return this.events
      .stream(ctx.workspaceId)
      .pipe(map((event) => ({ data: JSON.stringify(event) })));
  }

  // --- Acting -----------------------------------------------------------------

  /** Take over. From here the AI is silent on this conversation (IN-02). */
  @Post('conversations/:id/takeover')
  @RequirePermissions('conversation:takeover')
  async takeOver(@Param('id') id: string, @Body() body: unknown): Promise<ConversationSummaryView> {
    const input = parse(takeoverSchema, body ?? {});
    return this.inbox.takeOver(tenant(), parse(idSchema, id), input.reason);
  }

  /**
   * Hand the conversation back to the AI.
   *
   * The button a staff member presses when they step away, so the customer
   * is not left waiting on someone who has gone. If they forget, the
   * worker's sweep does the same thing after the workspace's idle window.
   */
  @Post('conversations/:id/handback')
  @RequirePermissions('conversation:takeover')
  async handBack(@Param('id') id: string): Promise<ConversationSummaryView> {
    return this.inbox.handBack(tenant(), parse(idSchema, id));
  }

  @Post('conversations/:id/reply')
  @RequirePermissions('conversation:reply')
  async reply(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ messageId: string; deduplicated: boolean }> {
    const input = parse(replySchema, body);

    return this.outbound.queueMessage(tenant(), {
      conversationId: parse(idSchema, id),
      kind: 'staff_reply',
      body: input.body,
      approvedBy: currentRequestContext()?.userId ?? undefined,
      idempotencyKey: input.idempotencyKey,
    });
  }

  @Post('conversations/:id/assign')
  @RequirePermissions('conversation:reply')
  async assign(@Param('id') id: string, @Body() body: unknown): Promise<ConversationSummaryView> {
    const input = parse(assignSchema, body);
    return this.inbox.assign(tenant(), parse(idSchema, id), input.assigneeId);
  }

  @Post('conversations/:id/notes')
  @RequirePermissions('conversation:reply')
  async addNote(@Param('id') id: string, @Body() body: unknown): Promise<NoteView> {
    const input = parse(noteSchema, body);
    return this.inbox.addNote(tenant(), parse(idSchema, id), input.body);
  }

  @Post('conversations/:id/close')
  @RequirePermissions('conversation:reply')
  async close(@Param('id') id: string): Promise<ConversationSummaryView> {
    return this.inbox.close(tenant(), parse(idSchema, id));
  }

  @Post('conversations/:id/summary')
  @RequirePermissions('conversation:read')
  async summarise(@Param('id') id: string): Promise<{ summary: string }> {
    return { summary: await this.inbox.refreshSummary(tenant(), parse(idSchema, id)) };
  }

  /** Approve a draft as written, or send an edited version of it. */
  @Post('drafts/:id/send')
  @RequirePermissions('draft:approve')
  async sendDraft(@Param('id') id: string, @Body() body: unknown): Promise<DecisionResult> {
    const input = parse(sendDraftSchema, body ?? {});
    return this.drafts.send(tenant(), parse(idSchema, id), input.body);
  }

  @Post('drafts/:id/reject')
  @RequirePermissions('draft:approve')
  async rejectDraft(@Param('id') id: string, @Body() body: unknown): Promise<DraftView> {
    const input = parse(rejectDraftSchema, body ?? {});
    return this.drafts.reject(tenant(), parse(idSchema, id), input.reason);
  }

  @Post('alerts/:id/acknowledge')
  @RequirePermissions('conversation:read')
  async acknowledge(@Param('id') id: string): Promise<AlertView> {
    return this.alerts.acknowledge(tenant(), parse(idSchema, id));
  }

  // --- Settings ---------------------------------------------------------------

  @Get('settings')
  @RequirePermissions('conversation:read')
  async settings(): Promise<ReturnType<InboxService['settings']>> {
    return this.inbox.settings(tenant());
  }

  /** Owner-only: these timings decide when the AI takes a chat back. */
  @Patch('settings')
  @RequirePermissions('agent:configure')
  async updateSettings(@Body() body: unknown): Promise<ReturnType<InboxService['settings']>> {
    return this.inbox.updateSettings(tenant(), parse(settingsSchema, body));
  }
}

/**
 * The authenticated tenant context.
 *
 * Read from the request store rather than taken from the request body, so
 * there is no route on which a caller can name the workspace they would
 * like to act in.
 */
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

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join('.');
    throw validationFailed(field ? `Invalid value for "${field}"` : 'Invalid request');
  }
  return result.data;
}
