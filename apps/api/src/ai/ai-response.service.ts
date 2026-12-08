import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type AiAgent, type Conversation, type Message } from '@cloudvision/database';
import {
  AI_MAX_KNOWLEDGE_CHARS,
  AI_MAX_RETRIEVED_CHUNKS,
  buildSystemPrompt,
  DEFAULT_AI_FALLBACK_MESSAGE,
  isCustomerServiceWindowOpen,
  requestsHumanHandover,
  validateAiResponse,
  type AiAction,
  type AiErrorCode,
  type AiStructuredResponse,
} from '@cloudvision/shared';
import { loadEnv } from '../env';
import { PrismaService } from '../prisma/prisma.service';
import { InboxService } from '../inbox/inbox.service';
import { isOutboundMessageLimitError } from '../entitlements/outbound-message-quota.service';
import { isContactLimitError } from '../entitlements/contact-quota.service';
import { loadWorkspaceEntitlements } from '../entitlements/plan-entitlements';
import { isRetryableSendFailure } from '../whatsapp/meta-send-failure';
import { AiProviderError } from './ai-provider';
import { AiProviderFactory } from './ai-provider.factory';
import { KnowledgeRetriever } from './knowledge-retriever';

/** Total attempts for one generation (the first plus two retries). */
export const AI_MAX_ATTEMPTS = 3;
/** Backoff before each retry, indexed by attempts made so far - 1. */
export const AI_RETRY_DELAYS_MS = [20_000, 90_000] as const;

/**
 * How long one executor's claim on a generation is honoured before another may
 * take it over. Comfortably longer than AI_REQUEST_TIMEOUT_MS plus a send, so
 * a slow provider is never treated as a crash.
 */
export const AI_CLAIM_LEASE_MS = 5 * 60_000;

export type AiRunOutcome = 'REPLIED' | 'HANDOVER' | 'NO_REPLY' | 'FAILED' | 'SKIPPED' | 'RETRY';

export interface AiRunResult {
  outcome: AiRunOutcome;
  generationId: string | null;
  errorCode: AiErrorCode | null;
  /** Set when the caller should try again later (transient provider failure). */
  retryAfterMs?: number | null;
}

export interface RunForMessageInput {
  organizationId: string;
  companyId: string;
  /** The inbound message being answered. */
  messageId: string;
  /** Set when an automation step drove this, so a step retry reuses the generation. */
  automationStepRunId?: string | null;
  /** Automation nodes may generate without sending. */
  send?: boolean;
  attempt?: number;
}

/**
 * The AI Agent engine: decides whether to answer an inbound message, builds a
 * bounded prompt from workspace knowledge, asks the configured provider, and
 * acts on the *validated* structured response.
 *
 * Three properties matter most here:
 *
 * - **It never sends anything itself.** Replies go through InboxService, so
 *   an AI message obeys the same WhatsApp connection, 24-hour window, contact
 *   quota, monthly outbound allowance and outbox rules as a human reply, and
 *   spends exactly the same quota unit.
 * - **The model chooses from three allow-listed actions.** Free-form text
 *   never drives behaviour; an unparseable or off-contract response is a
 *   failure that falls back safely rather than reaching a customer.
 * - **One generation per (agent, inbound message).** The unique index is the
 *   idempotency boundary, so a Meta redelivery, a requeued job or an
 *   automation retry cannot answer the same message twice or pay twice.
 */
@Injectable()
export class AiResponseService {
  private readonly logger = new Logger(AiResponseService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly providers: AiProviderFactory,
    private readonly retriever: KnowledgeRetriever,
    private readonly inbox: InboxService,
  ) {}

  /**
   * Answers one inbound message. Safe to call twice for the same message: the
   * second call finds the existing generation and does nothing.
   */
  public async runForMessage(input: RunForMessageInput): Promise<AiRunResult> {
    const { organizationId, companyId, messageId } = input;
    const send = input.send ?? true;
    const attempt = input.attempt ?? 1;

    const message = await this.prisma.message.findFirst({
      where: { organizationId, companyId, id: messageId },
      include: { conversation: true },
    });
    if (!message || message.direction !== 'INBOUND') {
      return { outcome: 'SKIPPED', generationId: null, errorCode: null };
    }

    const agent = await this.prisma.aiAgent.findUnique({ where: { organizationId_companyId: { organizationId, companyId } } });
    if (!agent || agent.status !== 'ACTIVE') {
      return { outcome: 'SKIPPED', generationId: null, errorCode: 'ai_agent_inactive' };
    }

    // Plan + subscription, the same default-deny rule every paid feature uses.
    const entitlements = await loadWorkspaceEntitlements(this.prisma, organizationId, companyId);
    if (!entitlements.inGoodStanding || !entitlements.ai.enabled) {
      return { outcome: 'SKIPPED', generationId: null, errorCode: 'ai_agent_inactive' };
    }

    const state = await this.conversationState(organizationId, companyId, message.conversationId, agent.id);
    if (state.handoverState !== 'AI' || !state.aiEnabled) {
      return { outcome: 'SKIPPED', generationId: null, errorCode: null };
    }
    // The workspace-wide auto-reply toggle governs the *standalone* inbound
    // path only, and AiTriggerService applies it before anything is queued;
    // this is the defence in depth for a job queued before it was turned off.
    // An automation step is a different instruction: the workspace drew a
    // flow that answers, so the step's own `sendReply` decides — otherwise the
    // node would silently do nothing with no reason the user could see.
    if (send && !agent.autoReplyEnabled && !input.automationStepRunId) {
      return { outcome: 'SKIPPED', generationId: null, errorCode: null };
    }

    // The durable claim: one row per (agent, inbound message). A second
    // caller loses the race and stops here rather than paying the provider.
    const existing = await this.prisma.aiGeneration.findUnique({
      where: { agentId_inboundMessageId: { agentId: agent.id, inboundMessageId: messageId } },
    });
    if (existing && existing.status !== 'PENDING') {
      return {
        outcome: existing.status === 'FAILED' ? 'FAILED' : (existing.status as AiRunOutcome),
        generationId: existing.id,
        errorCode: (existing.errorCode as AiErrorCode | null) ?? null,
      };
    }

    const generation =
      existing ??
      (await this.prisma.aiGeneration
        .create({
          data: {
            organizationId,
            companyId,
            agentId: agent.id,
            conversationId: message.conversationId,
            contactId: message.contactId,
            inboundMessageId: messageId,
            automationStepRunId: input.automationStepRunId ?? null,
            status: 'PENDING',
            provider: 'PENDING',
            model: 'PENDING',
            inputPreview: (message.body ?? message.caption ?? '').slice(0, 500),
            attempt,
          },
        })
        .catch(async (error: unknown) => {
          // Lost the race with a concurrent delivery of the same message.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            return this.prisma.aiGeneration.findUniqueOrThrow({
              where: { agentId_inboundMessageId: { agentId: agent.id, inboundMessageId: messageId } },
            });
          }
          throw error;
        }));

    if (generation.status !== 'PENDING') {
      return {
        outcome: generation.status === 'FAILED' ? 'FAILED' : (generation.status as AiRunOutcome),
        generationId: generation.id,
        errorCode: (generation.errorCode as AiErrorCode | null) ?? null,
      };
    }

    // Exactly one executor may spend the workspace's provider budget and
    // speak to the customer. An automation AI step and the standalone
    // auto-reply can both be pointed at the same inbound message, and BullMQ
    // can redeliver a stalled job — so the right to run is taken with one
    // conditional UPDATE and the loser stops here. Under READ COMMITTED the
    // second writer blocks on the row, then re-evaluates this WHERE against
    // the winner's committed values and matches nothing. A claim older than
    // the lease is presumed crashed and may be taken over.
    const now = new Date();
    const claimed = await this.prisma.aiGeneration.updateMany({
      where: {
        id: generation.id,
        status: 'PENDING',
        OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(now.getTime() - AI_CLAIM_LEASE_MS) } }],
      },
      data: { claimedAt: now },
    });
    if (claimed.count === 0) {
      return { outcome: 'SKIPPED', generationId: generation.id, errorCode: null };
    }

    return this.execute({ agent, message, conversation: message.conversation, generationId: generation.id, send, attempt });
  }

  // --- execution ----------------------------------------------------------

  private async execute(input: {
    agent: AiAgent;
    message: Message;
    conversation: Conversation;
    generationId: string;
    send: boolean;
    attempt: number;
  }): Promise<AiRunResult> {
    const { agent, message, conversation, generationId, send, attempt } = input;
    const question = (message.body ?? message.caption ?? '').trim();

    // An explicit request for a person is honoured in code, before any model
    // call: it must work when the provider is slow, broken or talked around.
    if (agent.handoverEnabled && requestsHumanHandover(question)) {
      await this.handOver(agent, conversation, 'customer_requested');
      return this.finish(generationId, {
        status: 'HANDOVER',
        action: 'HANDOVER',
        handedOver: true,
        outputPreview: 'Customer asked for a person.',
      });
    }

    const config = await this.prisma.aiProviderConfig.findUnique({
      where: { organizationId_companyId: { organizationId: agent.organizationId, companyId: agent.companyId } },
    });

    let provider;
    try {
      provider = await this.providers.create(config);
    } catch (error) {
      return this.failOrRetry(agent, conversation, generationId, error, attempt, send);
    }

    const env = loadEnv();
    const chunks = await this.retriever.retrieve({
      organizationId: agent.organizationId,
      companyId: agent.companyId,
      agentId: agent.id,
      question,
      limit: AI_MAX_RETRIEVED_CHUNKS,
      maxChars: AI_MAX_KNOWLEDGE_CHARS,
    });
    const systemPrompt = buildSystemPrompt({
      agentName: agent.name,
      tone: agent.tone,
      systemInstructions: agent.systemInstructions,
      knowledge: KnowledgeRetriever.format(chunks),
    });
    const history = await this.conversationContext(agent, conversation.id, message.id, agent.maxContextMessages);

    const startedAt = Date.now();
    let result;
    try {
      result = await provider.generateStructuredResponse({
        model: config?.model ?? 'unknown',
        systemPrompt,
        messages: [...history, { role: 'user' as const, content: question || '(no text)' }],
        maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
        temperature: 0.2,
        timeoutMs: env.AI_REQUEST_TIMEOUT_MS,
      });
    } catch (error) {
      return this.failOrRetry(agent, conversation, generationId, error, attempt, send, {
        provider: config?.provider ?? 'UNKNOWN',
        model: config?.model ?? 'unknown',
        latencyMs: Date.now() - startedAt,
      });
    }

    const latencyMs = Date.now() - startedAt;
    const validated = validateAiResponse(result.raw);
    const usage = {
      provider: config?.provider ?? 'UNKNOWN',
      model: config?.model ?? 'unknown',
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      totalTokens: result.totalTokens,
      latencyMs,
    };

    if (!validated.ok || !validated.value) {
      // Off-contract output never reaches a customer: hand over instead.
      if (agent.handoverEnabled) await this.handOver(agent, conversation, 'invalid_ai_response');
      return this.finish(generationId, {
        status: agent.handoverEnabled ? 'HANDOVER' : 'FAILED',
        handedOver: agent.handoverEnabled,
        errorCode: 'ai_provider_invalid_response',
        errorMessage: validated.error ?? 'The AI response did not match the required format.',
        ...usage,
      });
    }

    return this.act(agent, conversation, message, generationId, validated.value, usage, send);
  }

  /** Applies the validated action. The only three things the model can cause. */
  private async act(
    agent: AiAgent,
    conversation: Conversation,
    message: Message,
    generationId: string,
    response: AiStructuredResponse,
    usage: Record<string, unknown>,
    send: boolean,
  ): Promise<AiRunResult> {
    if (response.action === 'HANDOVER') {
      if (agent.handoverEnabled) await this.handOver(agent, conversation, 'ai_requested');
      return this.finish(generationId, {
        status: 'HANDOVER',
        action: 'HANDOVER',
        handedOver: agent.handoverEnabled,
        outputPreview: response.reason || 'The agent asked for a human.',
        ...usage,
      });
    }

    if (response.action === 'NO_REPLY') {
      return this.finish(generationId, {
        status: 'NO_REPLY',
        action: 'NO_REPLY',
        outputPreview: response.reason || 'No reply needed.',
        ...usage,
      });
    }

    if (!send) {
      return this.finish(generationId, {
        status: 'NO_REPLY',
        action: 'REPLY',
        outputPreview: response.reply,
        ...usage,
      });
    }

    // WhatsApp's own rule, checked before spending anything: a free-form AI
    // reply is only legal inside the 24-hour customer-service window, and the
    // MVP deliberately does not auto-pick a template to get around that.
    if (!isCustomerServiceWindowOpen(conversation.lastInboundAt)) {
      if (agent.handoverEnabled) await this.handOver(agent, conversation, 'outside_service_window');
      return this.finish(generationId, {
        status: agent.handoverEnabled ? 'HANDOVER' : 'NO_REPLY',
        action: 'REPLY',
        handedOver: agent.handoverEnabled,
        errorCode: 'ai_outside_service_window',
        outputPreview: response.reply,
        ...usage,
      });
    }

    try {
      const sent = await this.inbox.sendReply({
        organizationId: agent.organizationId,
        companyId: agent.companyId,
        conversationId: conversation.id,
        // No user session: the workspace's agent is acting, like a public API
        // send. The Inbox marks these as AI through the generation record.
        createdByUserId: null,
        source: 'AI_AGENT',
        input: {
          body: response.reply,
          // Idempotency key derived from the generation, so a retry of this
          // step replays the original message instead of sending twice.
          clientRequestId: aiSendRequestId(generationId),
        },
      });
      await this.prisma.aiConversationState.updateMany({
        where: { organizationId: agent.organizationId, companyId: agent.companyId, conversationId: conversation.id },
        data: { lastAiMessageAt: new Date() },
      });
      return this.finish(generationId, {
        status: 'REPLIED',
        action: 'REPLY',
        outboundMessageId: sent.id,
        outputPreview: response.reply,
        ...usage,
      });
    } catch (error) {
      return this.mapSendFailure(agent, conversation, generationId, error, usage);
    }
  }

  /** Send failures become a safe, recorded outcome — never an unhandled throw. */
  private async mapSendFailure(
    agent: AiAgent,
    conversation: Conversation,
    generationId: string,
    error: unknown,
    usage: Record<string, unknown>,
  ): Promise<AiRunResult> {
    if (isOutboundMessageLimitError(error)) {
      // The workspace is out of WhatsApp allowance. Not the AI's fault and
      // not retryable: record it and leave the conversation safe.
      if (agent.handoverEnabled) await this.handOver(agent, conversation, 'outbound_quota_exhausted');
      return this.finish(generationId, {
        status: agent.handoverEnabled ? 'HANDOVER' : 'FAILED',
        handedOver: agent.handoverEnabled,
        errorCode: 'outbound_message_limit_reached',
        errorMessage: 'This workspace has used its monthly outbound message allowance.',
        ...usage,
      });
    }
    if (isContactLimitError(error)) {
      return this.finish(generationId, {
        status: 'FAILED',
        errorCode: 'ai_internal_error',
        errorMessage: 'This workspace has reached its contact limit.',
        ...usage,
      });
    }
    if (isRetryableSendFailure(error)) {
      // Meta was momentarily unavailable — the existing send-path
      // classification, reused rather than re-derived.
      return { outcome: 'RETRY', generationId, errorCode: 'ai_provider_unavailable', retryAfterMs: null };
    }
    if (agent.handoverEnabled) await this.handOver(agent, conversation, 'send_failed');
    return this.finish(generationId, {
      status: agent.handoverEnabled ? 'HANDOVER' : 'FAILED',
      handedOver: agent.handoverEnabled,
      errorCode: 'ai_internal_error',
      errorMessage: error instanceof Error ? error.message.slice(0, 300) : 'The reply could not be sent.',
      ...usage,
    });
  }

  /** Transient provider failures retry; everything else fails safely. */
  private async failOrRetry(
    agent: AiAgent,
    conversation: Conversation,
    generationId: string,
    error: unknown,
    attempt: number,
    send: boolean,
    usage: Record<string, unknown> = {},
  ): Promise<AiRunResult> {
    const code: AiErrorCode =
      error instanceof AiProviderError ? error.code : 'ai_internal_error';
    const retryable =
      code === 'ai_provider_rate_limited' || code === 'ai_provider_unavailable' || code === 'ai_provider_timeout';

    if (retryable && attempt < AI_MAX_ATTEMPTS) {
      await this.prisma.aiGeneration.update({
        where: { id: generationId },
        // The claim is released with the same write that schedules the retry,
        // so the next attempt can take it without waiting out the lease.
        data: { attempt, errorCode: code, errorMessage: safeMessage(error), claimedAt: null },
      });
      return {
        outcome: 'RETRY',
        generationId,
        errorCode: code,
        retryAfterMs: AI_RETRY_DELAYS_MS[Math.min(attempt, AI_RETRY_DELAYS_MS.length) - 1] ?? null,
      };
    }

    // Out of attempts, or a permanent failure (bad key, unknown model,
    // unconfigured provider): hand over so the customer is not left waiting.
    if (send && agent.handoverEnabled) await this.handOver(agent, conversation, `ai_failed:${code}`);
    return this.finish(generationId, {
      status: send && agent.handoverEnabled ? 'HANDOVER' : 'FAILED',
      handedOver: send && agent.handoverEnabled,
      errorCode: code,
      errorMessage: safeMessage(error),
      attempt,
      ...usage,
    });
  }

  // --- conversation state -------------------------------------------------

  /** The conversation's AI state, created on first use with the workspace default. */
  public async conversationState(
    organizationId: string,
    companyId: string,
    conversationId: string,
    agentId: string | null,
  ) {
    const key = { organizationId_companyId_conversationId: { organizationId, companyId, conversationId } };
    const existing = await this.prisma.aiConversationState.findUnique({ where: key });
    if (existing) return existing;
    try {
      return await this.prisma.aiConversationState.create({
        data: { organizationId, companyId, conversationId, agentId, handoverState: 'AI', aiEnabled: true },
      });
    } catch (error) {
      // Two deliveries for the same conversation can arrive together. The
      // unique index settles it; the loser reads the winner's row rather
      // than failing a customer's message over a first-use default.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return this.prisma.aiConversationState.findUniqueOrThrow({ where: key });
      }
      throw error;
    }
  }

  /**
   * Hands the conversation to a human and stops AI replies immediately. The
   * fallback message is sent first when the window allows, so the customer
   * knows a person is coming rather than meeting silence.
   */
  public async handOver(
    agent: AiAgent,
    conversation: Conversation,
    reason: string,
    userId: string | null = null,
  ): Promise<void> {
    await this.prisma.aiConversationState.upsert({
      where: {
        organizationId_companyId_conversationId: {
          organizationId: agent.organizationId,
          companyId: agent.companyId,
          conversationId: conversation.id,
        },
      },
      update: { handoverState: 'HUMAN', handoverAt: new Date(), handoverReason: reason.slice(0, 120), handoverByUserId: userId },
      create: {
        organizationId: agent.organizationId,
        companyId: agent.companyId,
        conversationId: conversation.id,
        agentId: agent.id,
        handoverState: 'HUMAN',
        handoverAt: new Date(),
        handoverReason: reason.slice(0, 120),
        handoverByUserId: userId,
      },
    });

    const fallback = (agent.fallbackMessage || DEFAULT_AI_FALLBACK_MESSAGE).trim();
    if (!fallback || !isCustomerServiceWindowOpen(conversation.lastInboundAt)) return;
    try {
      await this.inbox.sendReply({
        organizationId: agent.organizationId,
        companyId: agent.companyId,
        conversationId: conversation.id,
        createdByUserId: null,
        // A platform courtesy notice on handover, not an AI-generated answer.
        source: 'SYSTEM',
        input: { body: fallback, clientRequestId: aiHandoverRequestId(conversation.id, reason) },
      });
    } catch (error) {
      // A failed courtesy message must never undo the handover itself.
      this.logger.warn(
        `Handover notice not sent for conversation ${conversation.id}: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
    }
  }

  /**
   * Recent conversation history, bounded and mapped to model roles. Only the
   * message text is included — never ids, tokens, webhook metadata or
   * anything else the model has no business seeing.
   */
  private async conversationContext(
    agent: AiAgent,
    conversationId: string,
    excludeMessageId: string,
    maxMessages: number,
  ): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
    const rows = await this.prisma.message.findMany({
      where: {
        organizationId: agent.organizationId,
        companyId: agent.companyId,
        conversationId,
        id: { not: excludeMessageId },
        type: { in: ['TEXT', 'TEMPLATE'] },
        status: { notIn: ['FAILED'] },
      },
      orderBy: { createdAt: 'desc' },
      take: Math.max(1, Math.min(maxMessages, 20)),
      select: { direction: true, body: true, createdAt: true },
    });
    return rows
      .reverse()
      .map((row) => ({
        role: row.direction === 'INBOUND' ? ('user' as const) : ('assistant' as const),
        content: (row.body ?? '').trim().slice(0, 1000),
      }))
      .filter((entry) => entry.content.length > 0);
  }

  /** Writes the terminal state of a generation and returns the matching outcome. */
  private async finish(
    generationId: string,
    data: {
      status: 'REPLIED' | 'HANDOVER' | 'NO_REPLY' | 'FAILED';
      action?: AiAction;
      handedOver?: boolean;
      outboundMessageId?: string;
      outputPreview?: string;
      errorCode?: AiErrorCode;
      errorMessage?: string;
      [key: string]: unknown;
    },
  ): Promise<AiRunResult> {
    const { status, action, handedOver, outboundMessageId, outputPreview, errorCode, errorMessage, ...usage } = data;
    await this.prisma.aiGeneration.update({
      where: { id: generationId },
      data: {
        status,
        action: action ?? null,
        handedOver: handedOver ?? false,
        outboundMessageId: outboundMessageId ?? null,
        outputPreview: outputPreview ? outputPreview.slice(0, 1000) : null,
        errorCode: errorCode ?? null,
        errorMessage: errorMessage ? errorMessage.slice(0, 300) : null,
        provider: typeof usage.provider === 'string' ? usage.provider : undefined,
        model: typeof usage.model === 'string' ? usage.model : undefined,
        promptTokens: typeof usage.promptTokens === 'number' ? usage.promptTokens : undefined,
        completionTokens: typeof usage.completionTokens === 'number' ? usage.completionTokens : undefined,
        totalTokens: typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined,
        latencyMs: typeof usage.latencyMs === 'number' ? usage.latencyMs : undefined,
        attempt: typeof usage.attempt === 'number' ? usage.attempt : undefined,
        completedAt: new Date(),
      },
    });
    return {
      outcome: status === 'FAILED' ? 'FAILED' : (status as AiRunOutcome),
      generationId,
      errorCode: errorCode ?? null,
    };
  }
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : 'The AI provider failed.';
}

/**
 * Deterministic idempotency keys for AI-originated sends, formatted as UUIDs
 * because Message.clientRequestId is a uuid column.
 */
export function aiSendRequestId(generationId: string): string {
  return uuidFrom(`ai-reply:${generationId}`);
}

export function aiHandoverRequestId(conversationId: string, reason: string): string {
  return uuidFrom(`ai-handover:${conversationId}:${reason}`);
}

function uuidFrom(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0') + hex.slice(18, 20),
    hex.slice(20, 32),
  ].join('-');
}
