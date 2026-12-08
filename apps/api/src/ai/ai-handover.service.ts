import { Injectable, NotFoundException } from '@nestjs/common';
import type { AiConversationStateView } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import type { TenantScope } from './ai-agent.service';

/**
 * Who answers a conversation, and the two buttons that change it.
 *
 * The rule that matters: a human reply never silently re-arms the agent.
 * Once a person takes over, the AI stays off for that conversation until
 * someone explicitly resumes it — so a customer cannot be handed back and
 * forth mid-sentence.
 */
@Injectable()
export class AiHandoverService {
  public constructor(private readonly prisma: PrismaService) {}

  /** The state for one conversation, defaulted for conversations never touched. */
  public async get(scope: TenantScope, conversationId: string): Promise<AiConversationStateView> {
    const [state, agent] = await Promise.all([
      this.prisma.aiConversationState.findUnique({
        where: { organizationId_companyId_conversationId: { ...scope, conversationId } },
      }),
      this.prisma.aiAgent.findUnique({ where: { organizationId_companyId: scope } }),
    ]);
    if (!state) {
      // No row yet: the conversation follows the workspace default, which is
      // "AI answers" only when an agent is actually active.
      return {
        conversationId,
        handoverState: agent?.status === 'ACTIVE' ? 'AI' : 'PAUSED',
        aiEnabled: agent?.status === 'ACTIVE',
        agentId: agent?.id ?? null,
        lastAiMessageAt: null,
        handoverAt: null,
        handoverReason: null,
      };
    }
    return this.toView(state);
  }

  /** "Take over": stops AI replies for this conversation immediately. */
  public async takeOver(scope: TenantScope, conversationId: string, userId: string): Promise<AiConversationStateView> {
    await this.requireConversation(scope, conversationId);
    const agent = await this.prisma.aiAgent.findUnique({ where: { organizationId_companyId: scope } });
    const state = await this.prisma.aiConversationState.upsert({
      where: { organizationId_companyId_conversationId: { ...scope, conversationId } },
      update: { handoverState: 'HUMAN', handoverAt: new Date(), handoverReason: 'manual', handoverByUserId: userId },
      create: {
        ...scope,
        conversationId,
        agentId: agent?.id ?? null,
        handoverState: 'HUMAN',
        handoverAt: new Date(),
        handoverReason: 'manual',
        handoverByUserId: userId,
      },
    });
    return this.toView(state);
  }

  /** "Resume AI": the next eligible customer message is answered again. */
  public async resume(scope: TenantScope, conversationId: string, userId: string): Promise<AiConversationStateView> {
    await this.requireConversation(scope, conversationId);
    const agent = await this.prisma.aiAgent.findUnique({ where: { organizationId_companyId: scope } });
    const state = await this.prisma.aiConversationState.upsert({
      where: { organizationId_companyId_conversationId: { ...scope, conversationId } },
      update: { handoverState: 'AI', aiEnabled: true, handoverAt: null, handoverReason: null, handoverByUserId: userId },
      create: { ...scope, conversationId, agentId: agent?.id ?? null, handoverState: 'AI', aiEnabled: true },
    });
    return this.toView(state);
  }

  /** "Pause AI": neither the agent nor a handover — simply off for this thread. */
  public async pause(scope: TenantScope, conversationId: string, userId: string): Promise<AiConversationStateView> {
    await this.requireConversation(scope, conversationId);
    const state = await this.prisma.aiConversationState.upsert({
      where: { organizationId_companyId_conversationId: { ...scope, conversationId } },
      update: { handoverState: 'PAUSED', aiEnabled: false, handoverByUserId: userId },
      create: { ...scope, conversationId, handoverState: 'PAUSED', aiEnabled: false, handoverByUserId: userId },
    });
    return this.toView(state);
  }

  /** Which of these conversations the AI has answered, for the Inbox list. */
  public async statesFor(scope: TenantScope, conversationIds: readonly string[]) {
    if (conversationIds.length === 0) return new Map<string, AiConversationStateView>();
    const rows = await this.prisma.aiConversationState.findMany({
      where: { ...scope, conversationId: { in: [...conversationIds] } },
    });
    return new Map(rows.map((row) => [row.conversationId, this.toView(row)]));
  }

  private async requireConversation(scope: TenantScope, conversationId: string): Promise<void> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { ...scope, id: conversationId },
      select: { id: true },
    });
    // Another tenant's conversation is indistinguishable from one that does
    // not exist.
    if (!conversation) throw new NotFoundException('Conversation not found.');
  }

  private toView(state: {
    conversationId: string;
    handoverState: string;
    aiEnabled: boolean;
    agentId: string | null;
    lastAiMessageAt: Date | null;
    handoverAt: Date | null;
    handoverReason: string | null;
  }): AiConversationStateView {
    return {
      conversationId: state.conversationId,
      handoverState: state.handoverState as AiConversationStateView['handoverState'],
      aiEnabled: state.aiEnabled,
      agentId: state.agentId,
      lastAiMessageAt: state.lastAiMessageAt?.toISOString() ?? null,
      handoverAt: state.handoverAt?.toISOString() ?? null,
      handoverReason: state.handoverReason,
    };
  }
}
