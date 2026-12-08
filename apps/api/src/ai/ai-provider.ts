import type { AiErrorCode, AiProviderName, AiStructuredResponse } from '@cloudvision/shared';

/**
 * The one contract every AI vendor is reached through.
 *
 * Nothing outside this folder imports a vendor SDK or knows which provider a
 * workspace selected: AiResponseService asks AiProviderFactory for an adapter
 * and calls these methods, so knowledge retrieval, handover, quota and
 * conversation context behave identically on OpenAI, Anthropic, Gemini and Ollama Cloud.
 *
 * Adapters are also the only place vendor-specific failures exist. Each one
 * normalises its errors into AiProviderError with a shared AiErrorCode, so
 * the engine's retry rules never branch on the vendor.
 */
export interface AiProvider {
  readonly name: AiProviderName;

  /**
   * Produces the structured response the platform acts on. The adapter asks
   * the vendor for JSON and returns the raw payload; validation against the
   * contract happens once, centrally, in validateAiResponse.
   */
  generateStructuredResponse(request: AiGenerationRequest): Promise<AiProviderResult>;

  /** Cheapest call that proves the key and model work. Used by "Test connection". */
  healthCheck(model: string): Promise<void>;

  /** Models this adapter suggests in the UI. Any model id may still be typed. */
  listSupportedModels(): readonly string[];
}

export interface AiGenerationRequest {
  model: string;
  systemPrompt: string;
  /** Oldest first. Roles are already mapped: customer -> user, business -> assistant. */
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>;
  maxOutputTokens: number;
  temperature: number;
  timeoutMs: number;
}

export interface AiProviderResult {
  /** Raw text or object the vendor returned; validated by the caller. */
  raw: unknown;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

/** A vendor failure, normalised. Never carries a key, header or request body. */
export class AiProviderError extends Error {
  public constructor(
    public readonly code: AiErrorCode,
    message: string,
    public readonly statusCode: number | null = null,
  ) {
    super(message);
    this.name = 'AiProviderError';
  }
}

/**
 * Maps an HTTP status to the shared vocabulary. One place, so a 429 from
 * Gemini is retried exactly like a 429 from OpenAI.
 *
 * The provider's own detail is accepted and deliberately dropped: callers
 * pass it so a future debug log has it to hand, but it never reaches a
 * message a user or a log line could see.
 */
export function aiErrorFromStatus(status: number, _detail: string): AiProviderError {
  if (status === 401 || status === 403) {
    return new AiProviderError('ai_provider_unauthorized', 'The AI provider rejected these credentials.', status);
  }
  if (status === 404) {
    return new AiProviderError('ai_model_not_supported', 'The AI provider does not recognise this model.', status);
  }
  if (status === 429) {
    return new AiProviderError('ai_provider_rate_limited', 'The AI provider is rate limiting this workspace.', status);
  }
  if (status === 408 || status === 504) {
    return new AiProviderError('ai_provider_timeout', 'The AI provider timed out.', status);
  }
  if (status >= 500) {
    return new AiProviderError('ai_provider_unavailable', 'The AI provider is temporarily unavailable.', status);
  }
  return new AiProviderError(
    'ai_provider_invalid_response',
    `The AI provider refused the request (HTTP ${status}).`,
    status,
  );
}

/** Turns a fetch/abort failure into the shared vocabulary. */
export function aiErrorFromTransport(error: unknown): AiProviderError {
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new AiProviderError('ai_provider_timeout', 'The AI provider did not respond in time.');
  }
  return new AiProviderError('ai_provider_unavailable', 'The AI provider could not be reached.');
}

/**
 * A structured response the platform can act on, once validated. Re-exported
 * so callers do not need the shared package for the common case.
 */
export type { AiStructuredResponse };
