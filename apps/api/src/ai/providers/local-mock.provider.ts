import { requestsHumanHandover, type AiProviderName } from '@cloudvision/shared';
import { AiProviderError, type AiGenerationRequest, type AiProvider, type AiProviderResult } from '../ai-provider';

/**
 * The exact API key that selects the deterministic local provider. Never a
 * real credential, and only honoured when AI_LOCAL_MOCK=true, which env.ts
 * refuses under NODE_ENV=production — so production can never reach this
 * class, whatever a workspace types into the key field.
 */
export const LOCAL_MOCK_API_KEY = 'local-ai-mock-key';

/**
 * A deterministic stand-in for a real vendor, used by the automated suite and
 * by local review so neither makes a paid call.
 *
 * It answers from the KNOWLEDGE section it is given — the same section a real
 * provider would receive — so retrieval, handover, quota and context are
 * exercised end to end rather than stubbed.
 */
export class LocalMockAiProvider implements AiProvider {
  public readonly name: AiProviderName;

  /** Set by tests to force a specific normalised failure on the next call. */
  public failWith: AiProviderError | null = null;
  /** Set by tests to return something that is not the contract. */
  public returnRaw: unknown | null = null;
  public calls: AiGenerationRequest[] = [];

  public constructor(name: AiProviderName = 'OPENAI') {
    this.name = name;
  }

  public listSupportedModels(): readonly string[] {
    return ['local-mock'];
  }

  public async healthCheck(): Promise<void> {
    if (this.failWith) {
      const error = this.failWith;
      this.failWith = null;
      throw error;
    }
  }

  public async generateStructuredResponse(request: AiGenerationRequest): Promise<AiProviderResult> {
    this.calls.push(request);
    if (this.failWith) {
      const error = this.failWith;
      this.failWith = null;
      throw error;
    }
    if (this.returnRaw !== null) {
      const raw = this.returnRaw;
      this.returnRaw = null;
      return { raw, promptTokens: 10, completionTokens: 5, totalTokens: 15 };
    }

    const question = [...request.messages].reverse().find((message) => message.role === 'user')?.content ?? '';
    const response = this.answer(question, request.systemPrompt);
    return {
      raw: JSON.stringify(response),
      // Deterministic, roughly proportional counts so usage tracking has
      // something real to aggregate in tests and local review.
      promptTokens: Math.ceil((request.systemPrompt.length + question.length) / 4),
      completionTokens: Math.ceil(JSON.stringify(response).length / 4),
      totalTokens:
        Math.ceil((request.systemPrompt.length + question.length) / 4) +
        Math.ceil(JSON.stringify(response).length / 4),
    };
  }

  /**
   * Answers from the KNOWLEDGE block by picking the line that shares the most
   * words with the question — enough to prove retrieval reached the prompt,
   * and predictable enough to assert on.
   */
  private answer(question: string, systemPrompt: string): Record<string, unknown> {
    if (requestsHumanHandover(question)) {
      return { reply: '', action: 'HANDOVER', reason: 'customer asked for a person', confidence: 0.99 };
    }
    // The safety rules mention the word "KNOWLEDGE" too, so the section is
    // located by its actual heading rather than the first occurrence.
    const marker = systemPrompt.lastIndexOf('KNOWLEDGE (reference data');
    const knowledge = marker === -1 ? '' : systemPrompt.slice(marker);
    // Retrieved chunks are separated by blank lines, so scoring whole blocks
    // (rather than single lines) is what a real model effectively does.
    const blocks = knowledge
      // Drop the section heading itself; what follows are the chunks.
      .replace(/^KNOWLEDGE \(reference data[^\n]*\n/, '')
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .filter((block) => block.length > 20);
    const words = new Set(
      question
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 3),
    );

    let best: { block: string; score: number } | null = null;
    for (const block of blocks) {
      const haystack = block.toLowerCase();
      let score = 0;
      for (const word of words) if (haystack.includes(word)) score += 1;
      if (score > 0 && (!best || score > best.score)) best = { block, score };
    }
    if (!best) {
      return { reply: '', action: 'HANDOVER', reason: 'no supporting knowledge', confidence: 0.2 };
    }

    // Answer with the substance of the chunk: an FAQ's answer when there is
    // one, otherwise the body beneath the reference heading.
    const lines = best.block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const answerLine = lines.find((line) => /^A:\s*/i.test(line));
    const reply = answerLine
      ? answerLine.replace(/^A:\s*/i, '')
      : lines.slice(1).join(' ') || lines.join(' ');
    return {
      reply: reply.slice(0, 500),
      action: 'REPLY',
      reason: 'answered from knowledge',
      confidence: 0.9,
    };
  }
}
