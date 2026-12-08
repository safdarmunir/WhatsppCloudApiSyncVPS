import { AI_PROVIDER_MODELS, type AiProviderName } from '@cloudvision/shared';
import {
  aiErrorFromStatus,
  aiErrorFromTransport,
  AiProviderError,
  type AiGenerationRequest,
  type AiProvider,
  type AiProviderResult,
} from '../ai-provider';
import { safeDetail } from './openai.provider';

const BASE_URL = 'https://api.anthropic.com/v1';
const API_VERSION = '2023-06-01';

interface MessagesResponse {
  content?: Array<{ type?: string; text?: string }>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * Anthropic Claude.
 *
 * Differs from OpenAI in three ways the adapter absorbs: the system prompt is
 * a top-level field rather than a message, authentication uses `x-api-key`,
 * and usage is reported as input/output tokens. Everything above this class
 * sees the same contract.
 */
export class AnthropicProvider implements AiProvider {
  public readonly name: AiProviderName = 'ANTHROPIC';

  public constructor(private readonly apiKey: string) {}

  public listSupportedModels(): readonly string[] {
    return AI_PROVIDER_MODELS.ANTHROPIC;
  }

  public async generateStructuredResponse(request: AiGenerationRequest): Promise<AiProviderResult> {
    const payload = await this.post<MessagesResponse>(
      '/messages',
      {
        model: request.model,
        max_tokens: request.maxOutputTokens,
        temperature: request.temperature,
        // Claude takes the system prompt out of band, which suits us: the
        // customer's words can never occupy the system role.
        system: request.systemPrompt,
        messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
      },
      request.timeoutMs,
    );
    const text = (payload.content ?? [])
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('')
      .trim();
    if (text.length === 0) {
      throw new AiProviderError('ai_provider_invalid_response', 'The AI provider returned an empty response.');
    }
    const inputTokens = payload.usage?.input_tokens ?? null;
    const outputTokens = payload.usage?.output_tokens ?? null;
    return {
      raw: text,
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens: inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null,
    };
  }

  public async healthCheck(model: string): Promise<void> {
    await this.post(
      '/messages',
      { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] },
      15_000,
    );
  }

  private async post<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: {
          'x-api-key': this.apiKey,
          'anthropic-version': API_VERSION,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw aiErrorFromTransport(error);
    }
    if (!response.ok) {
      throw aiErrorFromStatus(response.status, await safeDetail(response));
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new AiProviderError('ai_provider_invalid_response', 'The AI provider returned malformed JSON.');
    }
  }
}
