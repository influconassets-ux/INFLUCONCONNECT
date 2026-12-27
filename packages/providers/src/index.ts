export {
  WhatsAppClient,
  WhatsAppError,
  assertGraphHost,
  type WhatsAppClientOptions,
  type TemplateParameter,
  type SendResult,
} from './whatsapp/client.ts';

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
} from './whatsapp/payload.ts';

export {
  TelegramClient,
  TelegramError,
  TELEGRAM_MAX_TEXT,
  type TelegramClientOptions,
  type TelegramSendResult,
} from './telegram/client.ts';

export {
  readTelegramUpdate,
  type TelegramInbound,
  type TelegramInboundKind,
} from './telegram/payload.ts';

export { AnthropicChatProvider, ModelError, type AnthropicOptions } from './ai/anthropic.ts';

export { ExtractiveChatProvider } from './ai/extractive.ts';

export { ModelPool, type PoolAttempt, type PoolResult } from './ai/pool.ts';

export {
  MAX_SOURCE_CHARS,
  buildSourceBlock,
  buildSystemPrompt,
  buildUserPrompt,
} from './ai/prompt.ts';

export type {
  ChatProvider,
  Completion,
  CompletionRequest,
  EmbeddingProvider,
  RetrievedChunk,
} from './ai/types.ts';

export { GeminiChatProvider, isGeminiModel, type GeminiOptions } from './ai/gemini.ts';

export { chatProviderFor, defaultModel, type ProviderKeys } from './ai/select.ts';
