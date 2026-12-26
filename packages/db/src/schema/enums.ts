import { pgEnum } from 'drizzle-orm/pg-core';

/**
 * Enum definitions mirroring `migrations/0001_foundation.sql` and
 * `migrations/0002_customer_assistant.sql`.
 *
 * The SQL migrations are the source of truth for the database. These
 * declarations exist so TypeScript knows the permitted values; the schema
 * drift test compares the two and fails if they diverge.
 */

export const userRole = pgEnum('user_role', ['staff', 'owner', 'influcon_admin']);

export const workspaceStatus = pgEnum('workspace_status', [
  'provisioning',
  'active',
  'suspended',
  'closed',
]);

export const webhookProvider = pgEnum('webhook_provider', [
  'meta',
  'telegram',
  'razorpay',
  'widget',
]);

export const webhookState = pgEnum('webhook_state', ['received', 'processed', 'failed', 'ignored']);

export const channelType = pgEnum('channel_type', [
  'whatsapp',
  'web_widget',
  'telegram',
  'instagram',
  'email',
  'voice',
]);

export const channelStatus = pgEnum('channel_status', [
  'disconnected',
  'connecting',
  'connected',
  'error',
]);

export const agentMode = pgEnum('agent_mode', ['draft_only', 'auto_send']);

export const knowledgeKind = pgEnum('knowledge_kind', ['web_page', 'pdf', 'document', 'faq']);

/** The 50-question test (AI-07). */
export const qaRunState = pgEnum('qa_run_state', ['running', 'complete', 'abandoned']);

export const qaVerdict = pgEnum('qa_verdict', ['pending', 'good', 'wrong', 'unsafe']);

export const knowledgeStatus = pgEnum('knowledge_status', [
  'pending',
  'extracting',
  'awaiting_approval',
  'approved',
  'rejected',
  'archived',
]);

export const conversationState = pgEnum('conversation_state', [
  'ai_active',
  'draft_waiting',
  'staff_handling',
  'closed',
]);

export const messageDirection = pgEnum('message_direction', ['inbound', 'outbound']);

export const messageKind = pgEnum('message_kind', [
  'customer',
  'ai_reply',
  'staff_reply',
  'system',
  'template',
]);

export const deliveryStatus = pgEnum('delivery_status', [
  'pending',
  'sent',
  'delivered',
  'read',
  'failed',
]);

export const leadStage = pgEnum('lead_stage', ['new', 'interested', 'booked', 'completed', 'lost']);

export const leadScore = pgEnum('lead_score', ['hot', 'warm', 'cold']);

export const bookingStatus = pgEnum('booking_status', [
  'held',
  'confirmed',
  'rescheduled',
  'completed',
  'cancelled',
  'expired',
  'no_show',
]);

export const paymentStatus = pgEnum('payment_status', [
  'link_created',
  'paid',
  'late_payment',
  'cancelled',
  'refund_requested',
  'refunded',
  'failed',
]);

export const followUpStatus = pgEnum('follow_up_status', ['scheduled', 'sent', 'stopped', 'cold']);

export const handoverReason = pgEnum('handover_reason', [
  'customer_requested',
  'sensitive_topic',
  'low_confidence',
  'no_source',
  'refund_or_complaint',
  'safety_risk',
  'model_unavailable',
  'staff_initiated',
]);

export const templateStatus = pgEnum('template_status', [
  'draft',
  'pending',
  'approved',
  'rejected',
  'disabled',
]);

export const templateCategory = pgEnum('template_category', [
  'utility',
  'authentication',
  'marketing',
]);

export const aiReturnReason = pgEnum('ai_return_reason', [
  'staff_handback',
  'staff_idle',
  'staff_unavailable',
  'owner_override',
]);

export const draftState = pgEnum('draft_state', [
  'pending',
  'approved',
  'edited',
  'rejected',
  'superseded',
]);

export const alertKind = pgEnum('alert_kind', [
  'waiting_too_long',
  'urgent',
  'angry',
  'handover_requested',
  'staff_idle',
  'window_closing',
  'returned_to_ai',
]);

export const alertState = pgEnum('alert_state', ['open', 'acknowledged', 'resolved']);
