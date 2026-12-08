import { Injectable, Logger } from '@nestjs/common';
import type { Message, Prisma } from '@cloudvision/database';
import { loadWorkspaceEntitlements } from '../entitlements/plan-entitlements';
import { AiQueueService } from './ai-queue.service';

export interface StagedAiResponse {
  organizationId: string;
  companyId: string;
  messageId: string;
}

/**
 * Decides, during inbound processing, whether an inbound message should be
 * answered by the AI agent — and enqueues it afterwards.
 *
 * Deliberately cheap and total: it reads a little state and never calls a
 * provider, never sends anything and never throws. The expensive work happens
 * on the `ai-response` queue, so Meta's webhook acknowledgement never waits
 * for an AI provider, and a broken agent cannot stop message ingestion.
 *
 * Automations are evaluated independently; the two features observe the same
 * message without either depending on the other.
 */
@Injectable()
export class AiTriggerService {
  private readonly logger = new Logger(AiTriggerService.name);

  public constructor(private readonly queue: AiQueueService) {}

  /**
   * Called inside the inbound transaction. Returns what to enqueue after it
   * commits, or null when the agent should not answer this message.
   */
  public async stageForInboundMessage(
    tx: Prisma.TransactionClient,
    message: Pick<Message, 'id' | 'organizationId' | 'companyId' | 'conversationId' | 'direction' | 'type'>,
  ): Promise<StagedAiResponse | null> {
    // Only real inbound customer messages: never an outbound send, never a
    // status callback, and never a media/unknown type the agent cannot read.
    if (message.direction !== 'INBOUND') return null;
    if (message.type !== 'TEXT') return null;

    try {
      const { organizationId, companyId } = message;
      const agent = await tx.aiAgent.findUnique({
        where: { organizationId_companyId: { organizationId, companyId } },
        select: { id: true, status: true, autoReplyEnabled: true },
      });
      if (!agent || agent.status !== 'ACTIVE' || !agent.autoReplyEnabled) return null;

      const entitlements = await loadWorkspaceEntitlements(tx, organizationId, companyId);
      if (!entitlements.inGoodStanding || !entitlements.ai.enabled) return null;

      // A conversation a human has taken over is left alone entirely.
      const state = await tx.aiConversationState.findUnique({
        where: {
          organizationId_companyId_conversationId: { organizationId, companyId, conversationId: message.conversationId },
        },
        select: { handoverState: true, aiEnabled: true },
      });
      if (state && (state.handoverState !== 'AI' || !state.aiEnabled)) return null;

      return { organizationId, companyId, messageId: message.id };
    } catch (error) {
      // Inbound processing continues regardless: an AI eligibility fault must
      // never cost the customer's message.
      this.logger.error(
        `AI eligibility check failed for message ${message.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /** Enqueues after the inbound transaction commits. Never throws. */
  public async dispatch(staged: StagedAiResponse | null): Promise<void> {
    if (!staged) return;
    await this.queue.enqueue({ ...staged, attempt: 1 });
  }
}
