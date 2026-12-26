export {
  WhatsAppClient,
  WhatsAppError,
  assertGraphHost,
  type WhatsAppClientOptions,
  type TemplateParameter,
  type SendResult,
} from './whatsapp/client.js';

export {
  metaWebhookSchema,
  normaliseMetaWebhook,
  normalisePhone,
  type MetaWebhookBody,
  type NormalisedWebhook,
  type InboundMessage,
  type InboundKind,
  type DeliveryUpdate,
  type DeliveryState,
} from './whatsapp/payload.js';

export {
  TelegramClient,
  TelegramError,
  TELEGRAM_MAX_TEXT,
  type TelegramClientOptions,
  type TelegramSendResult,
} from './telegram/client.js';

export {
  readTelegramUpdate,
  type TelegramInbound,
  type TelegramInboundKind,
} from './telegram/payload.js';

export { AnthropicChatProvider, ModelError, type AnthropicOptions } from './ai/anthropic.js';

export { ExtractiveChatProvider } from './ai/extractive.js';

export { ModelPool, type PoolAttempt, type PoolResult } from './ai/pool.js';

export {
  MAX_SOURCE_CHARS,
  buildSourceBlock,
  buildSystemPrompt,
  buildUserPrompt,
} from './ai/prompt.js';

export type {
  ChatProvider,
  Completion,
  CompletionRequest,
  EmbeddingProvider,
  RetrievedChunk,
} from './ai/types.js';
