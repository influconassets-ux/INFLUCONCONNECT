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

/**
 * Which model to use when the agent row names none.
 *
 * A fixed constant is the wrong answer, because the default has to be a
 * model this deployment can actually reach. Holding only a Google key, a
 * constant of `claude-sonnet-5-6` means every newly provisioned workspace
 * names a vendor we have no key for, the pool skips it, and the extractive
 * provider answers instead — every question gets a quotation of the source
 * text, the assistant looks broken, and nothing in the console says why.
 * That is the shape of the bug this function exists to prevent, and it
 * stays invisible until somebody reads the replies.
 *
 * Anthropic wins when both keys are present: a deployment holding both
 * configured both deliberately, and that is the stronger model here.
 */
export function defaultModel(keys: ProviderKeys): string {
  if (keys.anthropicApiKey) return 'claude-sonnet-5-6';
  if (keys.googleAiApiKey) return 'gemini-3.5-flash';
  // Neither key. The pool will skip both and answer extractively, which is
  // the right outcome; naming a model here only decides the log line.
  return 'claude-sonnet-5-6';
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
