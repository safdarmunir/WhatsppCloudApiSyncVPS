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

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

interface GenerateContentResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
}

/**
 * Google Gemini.
 *
 * Three more vendor shapes absorbed here: the assistant role is called
 * "model", the system prompt is `systemInstruction`, and the key goes in a
 * header rather than a bearer token. `responseMimeType: application/json`
 * asks for the contract; it is still validated centrally.
 */
export class GeminiProvider implements AiProvider {
  public readonly name: AiProviderName = 'GEMINI';

  public constructor(private readonly apiKey: string) {}

  public listSupportedModels(): readonly string[] {
    return AI_PROVIDER_MODELS.GEMINI;
  }

  public async generateStructuredResponse(request: AiGenerationRequest): Promise<AiProviderResult> {
    const payload = await this.post<GenerateContentResponse>(
      `/models/${encodeURIComponent(request.model)}:generateContent`,
      {
        systemInstruction: { parts: [{ text: request.systemPrompt }] },
        contents: request.messages.map((message) => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }],
        })),
        generationConfig: {
          temperature: request.temperature,
          maxOutputTokens: request.maxOutputTokens,
          responseMimeType: 'application/json',
        },
      },
      request.timeoutMs,
    );
    const text = (payload.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part?.text ?? '')
      .join('')
      .trim();
    if (text.length === 0) {
      throw new AiProviderError('ai_provider_invalid_response', 'The AI provider returned an empty response.');
    }
    return {
      raw: text,
      promptTokens: payload.usageMetadata?.promptTokenCount ?? null,
      completionTokens: payload.usageMetadata?.candidatesTokenCount ?? null,
      totalTokens: payload.usageMetadata?.totalTokenCount ?? null,
    };
  }

  public async healthCheck(model: string): Promise<void> {
    await this.post(
      `/models/${encodeURIComponent(model)}:generateContent`,
      {
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        generationConfig: { maxOutputTokens: 1 },
      },
      15_000,
    );
  }

  private async post<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: {
          // Header rather than a query parameter, so the key cannot end up in
          // a proxy access log or an error URL.
          'x-goog-api-key': this.apiKey,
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
