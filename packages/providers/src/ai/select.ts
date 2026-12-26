import { AnthropicChatProvider } from './anthropic.ts';
import { GeminiChatProvider, isGeminiModel } from './gemini.ts';
import type { ChatProvider } from './types.ts';

/**
 * Which vendor answers for a given model name.
 *
 * The agent row names a model per workspace, so that name is the only
 * switch there needs to be: "gemini-2.5-flash" goes to Google, everything
 * else to Anthropic. Nothing above this function names a vendor, which is
 * the point of the ChatProvider interface, and a workspace can be moved
 * between vendors by editing one string.
 *
 * Both keys are passed whichever model is chosen. A provider reports
 * itself unconfigured when its key is missing and the pool then skips it
 * without a request, so handing over a key that is not needed costs
 * nothing and a missing one fails over rather than hanging.
 */

export interface ProviderKeys {
  readonly anthropicApiKey?: string | undefined;
  readonly googleAiApiKey?: string | undefined;
  readonly timeoutMs: number;
}

export function chatProviderFor(model: string, keys: ProviderKeys): ChatProvider {
  if (isGeminiModel(model)) {
    return new GeminiChatProvider({
      apiKey: keys.googleAiApiKey,
      model,
      timeoutMs: keys.timeoutMs,
    });
  }

  return new AnthropicChatProvider({
    apiKey: keys.anthropicApiKey,
    model,
    timeoutMs: keys.timeoutMs,
  });
}
