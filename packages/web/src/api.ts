/**
 * Talking to the API.
 *
 * Every call sends the session cookie and nothing else. There is no token
 * in local storage and no workspace id in any request: the server reads the
 * workspace from the session, so a browser cannot ask for another
 * business's inbox by changing a value it holds.
 */

import type { LeadScore, LeadSignal, LeadStage } from '@influcon/shared/lead';

/**
 * Where the browser sends these calls.
 *
 * Deployed, this is a path on the app's own origin (`/api`), served by the
 * route handler that proxies to the API. That is not indirection for its own
 * sake: the session cookie is `SameSite=Lax`, so it is only ever sent to the
 * site that set it, and a dashboard that called the API on another host
 * would be signed out on the very next request.
 *
 * Locally it is left unset and points straight at the API, because
 * `localhost:3000` and `localhost:4000` are the same site — a difference of
 * port is not a difference of site, so the cookie travels there already.
 *
 * This is deliberately NOT `NEXT_PUBLIC_API_URL`. That one is the API's real
 * public origin, which the widget snippet needs, because the snippet runs on
 * the customer's own website where a path of ours means nothing.
 */
const BASE = process.env.NEXT_PUBLIC_API_BASE ?? 'http://localhost:4000';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface Options {
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

export async function api<T>(path: string, options: Options = {}): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  const payload: unknown = text ? safeParse(text) : null;

  if (!response.ok) {
    throw new ApiError(response.status, messageFrom(payload, response.status));
  }

  return payload as T;
}

export function eventStreamUrl(): string {
  return `${BASE}/inbox/events`;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Turn an error payload into something worth showing.
 *
 * The API's messages are written for people, so they are used as they are.
 * The fallbacks exist for the cases where there is no message at all —
 * never show a bare status code to someone trying to answer a customer.
 */
function messageFrom(payload: unknown, status: number): string {
  if (
    typeof payload === 'object' &&
    payload !== null &&
    'error' in payload &&
    typeof (payload as { error?: { message?: unknown } }).error?.message === 'string'
  ) {
    return (payload as { error: { message: string } }).error.message;
  }

  if (status === 401) return 'Your session has ended. Sign in again.';
  if (status === 403) return 'You do not have access to this.';
  if (status === 404) return 'That conversation is no longer here.';
  return 'Something went wrong. Try again.';
}

// --- Shapes the inbox reads -------------------------------------------------

export interface Conversation {
  id: string;
  contactName: string | null;
  channelKind: string;
  state: 'ai_active' | 'draft_waiting' | 'staff_handling' | 'closed';
  aiEnabled: boolean;
  assignedTo: string | null;
  takenOverBy: string | null;
  handoverReason: string | null;
  releaseNeedsPerson: boolean;
  lastMessageAt: string | null;
  lastCustomerMessageAt: string | null;
  awaitingReplySince: string | null;
  summary: string | null;
  /** The last thing said, for the queue line. Not the summary. */
  preview: string | null;
  previewFromCustomer: boolean;
  openAlerts: number;
  hasPendingDraft: boolean;
}

export interface TranscriptMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  kind: 'customer' | 'ai_reply' | 'staff_reply' | 'system' | 'template';
  body: string | null;
  deliveryStatus: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
  confidence: number | null;
  modelUsed: string | null;
  approvedBy: string | null;
  createdAt: string;
}

export interface Draft {
  id: string;
  conversationId: string;
  state: string;
  body: string;
  editedBody: string | null;
  confidence: number | null;
  modelUsed: string | null;
  sourceChunkIds: string[];
  createdAt: string;
}

export interface WindowStatus {
  applies: boolean;
  open: boolean;
  expiresAt: string | null;
  closingSoon: boolean;
}

export interface Note {
  id: string;
  authorId: string | null;
  body: string;
  createdAt: string;
}

export interface Alert {
  id: string;
  conversationId: string;
  kind: string;
  state: string;
  detail: string | null;
  createdAt: string;
}

export interface Me {
  name: string;
  role: 'staff' | 'owner' | 'influcon_admin';
  permissions: string[];
}

export interface InboxSettings {
  waitingAlertMinutes: number;
  staffIdleAlertMinutes: number;
  autoReturnToAi: boolean;
  autoReturnMinutes: number;
}

// --- The assistant (work package 1.4) ---------------------------------------

export interface KnowledgeSource {
  id: string;
  kind: string;
  title: string;
  status: 'pending' | 'extracting' | 'awaiting_approval' | 'approved' | 'rejected' | 'archived';
  sourceUrl: string | null;
  charCount: number | null;
  chunkCount: number;
  extractError: string | null;
  createdAt: string;
  approvedAt: string | null;
  rejectedAt: string | null;
  rejectReason: string | null;
}

export interface Passage {
  ordinal: number;
  content: string;
  locator: string | null;
}

/** One page found on a business's own website, not yet read. */
export interface SitePage {
  url: string;
  title: string;
}

export interface SiteDiscovery {
  origin: string;
  pages: SitePage[];
}

export interface AgentSettingsView {
  id: string;
  name: string;
  tone: string;
  systemRules: string;
  mode: 'draft_only' | 'auto_send';
  confidenceLimit: number;
  maxReplyChars: number;
  primaryModel: string | null;
  backupModel: string | null;
  qaPassedAt: string | null;
  approvedSources: number;
}

export interface QaRun {
  id: string;
  state: 'running' | 'complete' | 'abandoned';
  requiredCount: number;
  passMark: number;
  passed: boolean | null;
  startedAt: string;
  finishedAt: string | null;
  answered: number;
  judged: number;
  good: number;
  wrong: number;
  unsafe: number;
}

export interface QaItem {
  id: string;
  ordinal: number;
  question: string;
  answer: string | null;
  decision: 'send' | 'draft' | 'handover' | null;
  handoverReason: string | null;
  confidence: number | null;
  modelUsed: string | null;
  language: string;
  verdict: 'pending' | 'good' | 'wrong' | 'unsafe';
  comment: string | null;
  sources: { title: string; locator: string | null }[];
}

export interface UnansweredQuestion {
  id: string;
  question: string;
  language: string;
  occurrences: number;
  lastSeenAt: string;
  conversationId: string | null;
}

// --- The pipeline (work package 1.5) ----------------------------------------

/**
 * Dates arrive as strings here, not Date objects.
 *
 * The API types them as `Date` because that is what the database hands it,
 * but JSON has no date, so everything that crosses the wire is an ISO
 * string. Typing them honestly stops a `.getTime()` that would work in a
 * test against the service and fail in a browser.
 */
export interface Lead {
  id: string;
  stage: LeadStage;
  score: LeadScore | null;
  scoreReason: string | null;
  scoreWeight: number | null;
  signals: LeadSignal[];
  need: string | null;
  source: string | null;
  lostReason: string | null;
  assignedTo: string | null;
  assignedToName: string | null;
  contactId: string;
  contactName: string | null;
  conversationId: string | null;
  capturedAutomatically: boolean;
  stageChangedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface LeadColumn {
  stage: LeadStage;
  /** Every lead in the stage, which may exceed the cards returned. */
  total: number;
  leads: Lead[];
}

export interface StageChange {
  fromStage: LeadStage | null;
  toStage: LeadStage;
  movedBy: string | null;
  movedByName: string | null;
  reason: string | null;
  movedAt: string;
}

// --- Channels (work package 1.2) --------------------------------------------

/**
 * A way in, as the setup screen is allowed to see it.
 *
 * There is no token here and no route that returns one. Once a channel's
 * credentials are set they can be replaced, never read back, so this view is
 * the whole of what the dashboard ever knows about them.
 */
export interface Channel {
  id: string;
  kind: string;
  displayName: string | null;
  externalAccountId: string;
  status: string;
  widgetPublicKey: string | null;
  allowedOrigins: string[];
  hasCredentials: boolean;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  lastHealthyAt: string | null;
  failureStreak: number;
  lastError: string | null;
}

// --- InfluCon's own operations (requirement IN-04) --------------------------

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  status: string;
  ownerEmail: string | null;
  ownerName: string | null;
  userCount: number;
  channelCount: number;
  conversationCount: number;
  lastMessageAt: string | null;
  createdAt: string;
}

/**
 * What provisioning returns, once.
 *
 * `temporaryPassword` arrives in this response and in no other. There is no
 * route that reads it back, so if the operator closes the screen without
 * passing it on, the only way forward is to issue a new one.
 */
export interface ProvisionedWorkspace {
  workspaceId: string;
  slug: string;
  ownerEmail: string;
  temporaryPassword: string;
}

export interface QueueDepth {
  name: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
}

export interface PlatformHealth {
  workspacesActive: number;
  workspacesSuspended: number;
  channelsTotal: number;
  channelsInError: number;
  channelsDisconnected: number;
  messages24h: number;
  replies24h: number;
  failedSends24h: number;
  webhooksFailed24h: number;
  conversationsWaiting: number;
  oldestWaitMinutes: number;
  /** Null when Redis could not be reached. Not zero — that would be a lie. */
  queues: QueueDepth[] | null;
}

export interface UsageRow {
  workspaceId: string;
  name: string;
  slug: string;
  status: string;
  inbound: number;
  aiReplies: number;
  staffReplies: number;
  modelCalls: number;
  conversations: number;
  activeChannels: number;
}

export interface SupportGrant {
  id: string;
  workspaceId: string;
  workspaceName: string;
  grantedByName: string;
  grantedToId: string;
  grantedToName: string;
  reason: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  live: boolean;
}
