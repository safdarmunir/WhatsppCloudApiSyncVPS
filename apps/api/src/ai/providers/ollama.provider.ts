import { AI_ACTIONS, AI_PROVIDER_MODELS, type AiProviderName } from '@cloudvision/shared';
import {
  aiErrorFromStatus,
  aiErrorFromTransport,
  AiProviderError,
  type AiGenerationRequest,
  type AiProvider,
  type AiProviderResult,
} from '../ai-provider';
import { safeDetail } from './openai.provider';

/** Ollama Cloud. Never a local Ollama server — see the class comment. */
export const OLLAMA_CLOUD_BASE_URL = 'https://ollama.com/api';

interface ChatResponse {
  message?: { content?: string; thinking?: string };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * The response contract as a JSON schema. Ollama's `format` constrains the
 * model's output to it; the reply is still validated centrally, so a model
 * that drifts fails the contract rather than reaching a customer.
 */
const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    action: { type: 'string', enum: [...AI_ACTIONS] },
    reason: { type: 'string' },
    confidence: { type: 'number' },
  },
  required: ['reply', 'action'],
} as const;

/**
 * Ollama Cloud, at its official endpoint only.
 *
 * Like the other adapters the host is a constant, never configuration: a
 * localhost or workspace-supplied address would let a tenant choose where
 * its key — and its customers' messages — are sent.
 *
 * Vendor shapes absorbed here: the system prompt is a `system` message,
 * output tokens are `options.num_predict`, structured output is a JSON
 * schema in `format`, and usage arrives as `prompt_eval_count` /
 * `eval_count` rather than a usage object.
 */
export class OllamaProvider implements AiProvider {
  public readonly name: AiProviderName = 'OLLAMA';

  public constructor(private readonly apiKey: string) {}

  public listSupportedModels(): readonly string[] {
    return AI_PROVIDER_MODELS.OLLAMA;
  }

  public async generateStructuredResponse(request: AiGenerationRequest): Promise<AiProviderResult> {
    const payload = await this.post<ChatResponse>(
      '/chat',
      {
        model: request.model,
        stream: false,
        format: RESPONSE_SCHEMA,
        ...thinkSetting(request.model),
        options: { temperature: request.temperature, num_predict: request.maxOutputTokens },
        messages: [
          { role: 'system', content: request.systemPrompt },
          ...request.messages.map((message) => ({ role: message.role, content: message.content })),
        ],
      },
      request.timeoutMs,
    );
    // Only `content` is the answer. Reasoning (`thinking`) is never parsed,
    // stored or sent — it may quote the knowledge base or the prompt.
    const content = payload.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new AiProviderError('ai_provider_invalid_response', 'The AI provider returned an empty response.');
    }
    const promptTokens = countOrNull(payload.prompt_eval_count);
    const completionTokens = countOrNull(payload.eval_count);
    return {
      raw: content,
      promptTokens,
      completionTokens,
      // A total is only reported when both halves were; never estimated.
      totalTokens: promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null,
    };
  }

  /**
   * Checks the model first with the free metadata endpoint, so an unknown
   * model fails without any inference. Ollama Cloud exposes no endpoint that
   * validates a key without generating, so the key is then proven with the
   * same one-token chat the other adapters use.
   */
  public async healthCheck(model: string): Promise<void> {
    await this.post('/show', { model }, 10_000);
    await this.post(
      '/chat',
      {
        model,
        stream: false,
        ...thinkSetting(model),
        options: { num_predict: 1 },
        messages: [{ role: 'user', content: 'ping' }],
      },
      15_000,
    );
  }

  private async post<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${OLLAMA_CLOUD_BASE_URL}${path}`, {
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

/**
 * Keeps reasoning as small as each model family allows, so the output budget
 * goes to the answer. gpt-oss cannot turn thinking off, only down; Gemma and
 * Nemotron accept `false`. Other models get the vendor default rather than a
 * value they might reject.
 */
export function thinkSetting(model: string): { think?: boolean | 'low' } {
  if (model.startsWith('gpt-oss')) return { think: 'low' };
  if (model.startsWith('gemma4') || model.startsWith('nemotron-3')) return { think: false };
  return {};
}

function countOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
