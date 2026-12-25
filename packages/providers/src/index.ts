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
