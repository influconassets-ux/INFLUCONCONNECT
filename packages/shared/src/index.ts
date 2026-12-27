export {
  ROLES,
  PERMISSIONS,
  can,
  decide,
  permissionsFor,
  isRole,
  type Role,
  type Permission,
  type AccessContext,
  type AccessDecision,
} from './rbac.js';

export {
  AppError,
  isAppError,
  unauthenticated,
  forbidden,
  notFound,
  conflict,
  validationFailed,
  dependencyUnavailable,
  type ErrorCode,
  type AppErrorOptions,
} from './errors.js';

export {
  uuidSchema,
  isTenantContext,
  assertValidTenantContext,
  type TenantContext,
  type SystemContext,
  type ExecutionContext,
} from './tenant.js';

export {
  serviceWindow,
  canSend,
  SERVICE_WINDOW_MS,
  SERVICE_WINDOW_WARNING_MS,
  type SendKind,
  type ServiceWindowInput,
  type ServiceWindowState,
  type SendPermission,
} from './service-window.js';

export { checkOrigin, normaliseOrigin, type OriginCheck } from './origin.js';

export {
  sealEnvelope,
  openEnvelope,
  envelopeKeyId,
  ENVELOPE_VERSION,
  ENVELOPE_KEY_BYTES,
  type EncryptionAad,
} from './envelope.js';

export {
  DEFAULT_INBOX_SETTINGS,
  HANDOVER_REASONS,
  NO_AUTO_RETURN_REASONS,
  isSensitive,
  readInboxSettings,
  reviewTakeover,
  waitingTooLong,
  type HandoverAction,
  type HandoverReason,
  type HeldConversation,
  type InboxSettings,
} from './handover.js';

export {
  LANGUAGES,
  decideReply,
  greetingReply,
  isGreetingOnly,
  detectLanguage,
  riskIn,
  statesAClaim,
  unsourcedFigures,
  type AgentMode,
  type AgentSettings,
  type Language,
  type ReplyAction,
  type ReplyCandidate,
  type ReplyDecision,
} from './agent.js';

export {
  CHUNK_MAX_CHARS,
  CHUNK_MIN_CHARS,
  CHUNK_OVERLAP_CHARS,
  CHUNK_TARGET_CHARS,
  chunkText,
  htmlToText,
  normaliseQuestion,
  tidyText,
  type Chunk,
} from './knowledge.js';

export {
  HOT_THRESHOLD,
  LEAD_SCORES,
  LEAD_STAGES,
  LEAD_THRESHOLD,
  STALE_DAYS,
  TERMINAL_STAGES,
  WARM_THRESHOLD,
  readIntent,
  reviewStageMove,
  scoreLead,
  type IntentReading,
  type LeadScore,
  type LeadSignal,
  type LeadSignalKind,
  type LeadStage,
  type ScoreInput,
  type ScoredLead,
  type StageMove,
} from './lead.js';

export {
  hasErrorReporter,
  redactSecrets,
  reportError,
  setErrorReporter,
  type ErrorReport,
  type ErrorReporter,
} from './reporting.js';
