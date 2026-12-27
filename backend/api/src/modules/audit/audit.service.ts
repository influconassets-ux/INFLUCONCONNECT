import { Injectable, Logger } from '@nestjs/common';

import { schema, type Database } from '@influcon/db';
import type { TenantContext } from '@influcon/shared';

/**
 * Writing to the audit log (AD-03).
 *
 * Two deliberate properties:
 *
 *  - It writes inside the caller's transaction. An audit record that can
 *    commit while the action it describes rolls back, or the reverse, is
 *    worse than no record, because it is a record that cannot be trusted.
 *  - `audit_log` is append-only, enforced by trigger and by revoked
 *    privileges, so there is no update or delete method here and there
 *    cannot be one.
 *
 * Values are stored as JSON. Callers pass the fields that changed, never a
 * whole row: an audit entry is read by people during an incident, and a
 * dump of every column hides the one thing that moved. Message bodies and
 * customer contact details never belong here — the transcript already holds
 * them under the same tenancy rules, and copying them into a second table
 * doubles the surface for no gain.
 */

export type AuditAction =
  | 'conversation.takeover'
  | 'conversation.handback'
  | 'conversation.auto_return'
  | 'conversation.assign'
  | 'conversation.close'
  | 'conversation.reopen'
  | 'conversation.note'
  | 'draft.approve'
  | 'draft.edit'
  | 'draft.reject'
  | 'alert.acknowledge'
  | 'inbox.settings'
  // Work package 1.4. Approving content is the single most consequential
  // action an owner takes in this product: it is the moment a sentence
  // becomes something the assistant may say to a customer unsupervised.
  | 'knowledge.added'
  | 'knowledge.approved'
  | 'knowledge.rejected'
  | 'knowledge.archived'
  | 'knowledge.question_answered'
  | 'agent.settings'
  | 'agent.qa_started'
  | 'agent.qa_judged'
  | 'agent.qa_finished'
  | 'lead.created'
  | 'lead.moved'
  | 'lead.assigned'
  // Platform operations, recorded in InfluCon's own workspace rather than
  // the customer's: the actor is an InfluCon operator and the customer's
  // audit log is theirs to read, not a record of our administration.
  | 'workspace.provisioned'
  | 'workspace.owner_password_reset'
  | 'workspace.status_changed'
  | 'support.grant_revoked';

export interface AuditEntry {
  readonly action: AuditAction;
  readonly targetType: string;
  readonly targetId: string;
  readonly oldValue?: Record<string, unknown>;
  readonly newValue?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  /**
   * Record an action in the caller's transaction.
   *
   * `ctx` is explicit rather than ambient so that a background job — which
   * has no request to read an actor from — has to state what it is acting
   * as, instead of silently recording "nobody".
   */
  async record(tx: Database, ctx: TenantContext, entry: AuditEntry): Promise<void> {
    await tx.insert(schema.auditLog).values({
      workspaceId: ctx.workspaceId,
      actorUserId: ctx.userId ?? null,
      actorRole: ctx.role,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      oldValue: entry.oldValue ?? null,
      newValue: entry.newValue ?? null,
      requestId: isUuid(ctx.requestId) ? ctx.requestId : null,
    });

    this.logger.debug({ action: entry.action, target: entry.targetType }, 'Audit entry recorded');
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `request_id` is a uuid column, and a background job's correlation id is
 * not always one. A non-uuid is dropped rather than failing the action it
 * was describing: losing a correlation id is a nuisance, losing the audit
 * record is an incident.
 */
function isUuid(value: string | undefined): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}
