/**
 * What the assistant needs from a model, and nothing more (task 1.4.4).
 *
 * Phase 0 item 0.2.3 — "confirm the final AI models" — is still open, and
 * the answer will change again after that. So nothing above this layer
 * names a vendor: the reply pipeline asks for a completion, and which
 * company's computer produces it is a configuration detail.
 *
 * The interface is deliberately small. No streaming (a WhatsApp reply
 * arrives all at once), no tool calling (1.4 answers questions from
 * approved text; booking and payments come later), no conversation state
 * held by the provider.
 */

export interface RetrievedChunk {
  readonly chunkId: string;
  readonly content: string;
  readonly sourceTitle: string;
  readonly locator: string | null;
  /** 0 to 1, from retrieval rather than from the model. */
  readonly score: number;
}

export interface CompletionRequest {
  /** The customer's message, verbatim. */
  readonly question: string;
  /** Approved content, best first. The model may use nothing else. */
  readonly sources: readonly RetrievedChunk[];
  /** Earlier turns, oldest first, for pronouns and follow-ups. */
  readonly history: readonly { readonly who: 'customer' | 'business'; readonly text: string }[];
  /** Which language to answer in. */
  readonly language: 'en' | 'hi' | 'hi-en';
  /** The business's own voice and rules, from the agent record. */
  readonly tone: string;
  readonly systemRules: string;
  /** Hard ceiling on the reply, in characters. */
  readonly maxChars: number;
}

export interface Completion {
  /** The reply, or null if the model declined to answer. */
  readonly text: string | null;
  /**
   * How sure the model is, 0 to 1.
   *
   * Models are famously bad at this, so it is treated as one input to the
   * decision rather than the decision. Retrieval score is the other.
   */
  readonly confidence: number;
  /** Exactly which model answered, for the audit trail and AI-03. */
  readonly model: string;
}

export interface ChatProvider {
  /** Stable name for logs and the model_used column. */
  readonly name: string;
  /** False when the key is missing, so selection can skip it without trying. */
  readonly configured: boolean;
  complete(request: CompletionRequest, signal: AbortSignal): Promise<Completion>;
}

/**
 * Embeddings, for the vector half of retrieval.
 *
 * Declared here and not yet implemented: see the note in retrieval about
 * what works without one.
 */
export interface EmbeddingProvider {
  readonly name: string;
  readonly configured: boolean;
  /** Must match the width of knowledge_chunk.embedding. */
  readonly dimensions: number;
  embed(texts: readonly string[], signal: AbortSignal): Promise<number[][]>;
}
