/**
 * Talking to the API.
 *
 * Every call sends the session cookie and nothing else. There is no token
 * in local storage and no workspace id in any request: the server reads the
 * workspace from the session, so a browser cannot ask for another
 * business's inbox by changing a value it holds.
 */

const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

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
