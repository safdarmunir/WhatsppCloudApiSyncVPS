import { AI_PROVIDER_MODELS, type AiProviderName } from '@cloudvision/shared';
import {
  aiErrorFromStatus,
  aiErrorFromTransport,
  AiProviderError,
  type AiGenerationRequest,
  type AiProvider,
  type AiProviderResult,
} from '../ai-provider';

const OPENAI_BASE_URL = 'https://api.openai.com/v1';

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/**
 * OpenAI, at its official endpoint only.
 *
 * The endpoint is a constant, not configuration: a workspace-supplied base
 * URL would let a tenant choose where its own provider key is sent, which is
 * an egress and credential risk this release does not need to take. Support
 * for OpenAI-compatible deployments can return as its own feature, with
 * connection pinning and egress controls.
 *
 * JSON is requested with `response_format: json_object`, but the reply is
 * still validated centrally — a model that ignores the instruction fails the
 * contract rather than reaching a customer.
 */
export class OpenAiProvider implements AiProvider {
  public readonly name: AiProviderName = 'OPENAI';

  public constructor(private readonly apiKey: string) {}

  public listSupportedModels(): readonly string[] {
    return AI_PROVIDER_MODELS.OPENAI;
  }

  public async generateStructuredResponse(request: AiGenerationRequest): Promise<AiProviderResult> {
    const body = {
      model: request.model,
      temperature: request.temperature,
      max_tokens: request.maxOutputTokens,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: request.systemPrompt },
        ...request.messages.map((message) => ({ role: message.role, content: message.content })),
      ],
    };
    const payload = await this.post<ChatCompletionResponse>('/chat/completions', body, request.timeoutMs);
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new AiProviderError('ai_provider_invalid_response', 'The AI provider returned an empty response.');
    }
    return {
      raw: content,
      promptTokens: payload.usage?.prompt_tokens ?? null,
      completionTokens: payload.usage?.completion_tokens ?? null,
      totalTokens: payload.usage?.total_tokens ?? null,
    };
  }

  public async healthCheck(model: string): Promise<void> {
    await this.post(
      '/chat/completions',
      {
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      },
      15_000,
    );
  }

  private async post<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
    const url = `${OPENAI_BASE_URL}${path}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          // The key travels only here, never into a log, an error or a response.
          authorization: `Bearer ${this.apiKey}`,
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

/** Reads a short, safe error detail. Never echoed back to a customer. */
export async function safeDetail(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 200);
  } catch {
    return '';
  }
}
