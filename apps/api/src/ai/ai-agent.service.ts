import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type AiAgent, type AiProviderConfig } from '@cloudvision/database';
import {
  AI_DEFAULT_CONTEXT_MESSAGES,
  AI_PROVIDER_DEFAULT_MODEL,
  DEFAULT_AI_FALLBACK_MESSAGE,
  type AiAgentOverview,
  type AiAgentView,
  type AiErrorCode,
  type AiGenerationView,
  type AiProviderSettingsView,
  type AiUsageBucket,
  type AiUsageSummary,
  type ListAiGenerationsQuery,
  type SaveAiProviderInput,
  type UpsertAiAgentInput,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { aiDenial, entitlementForbidden, loadWorkspaceEntitlements } from '../entitlements/plan-entitlements';
import { AiProviderError } from './ai-provider';
import { AiProviderFactory } from './ai-provider.factory';
import { AiProviderKeyCipher } from './ai-provider-key.cipher';

export interface TenantScope {
  organizationId: string;
  companyId: string;
}

/**
 * Agent configuration, provider credentials and usage reporting.
 *
 * Every read and write is scoped by (organizationId, companyId) from the
 * session, and the stored API key never leaves this class: callers get a
 * masked hint, never the key, and the key is decrypted only inside
 * AiProviderFactory for the duration of one provider call.
 */
@Injectable()
export class AiAgentService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly providers: AiProviderFactory,
    private readonly cipher: AiProviderKeyCipher,
  ) {}

  // --- agent --------------------------------------------------------------

  public async overview(scope: TenantScope): Promise<AiAgentOverview> {
    const entitlements = await loadWorkspaceEntitlements(this.prisma, scope.organizationId, scope.companyId);
    const [agent, config, usage] = await Promise.all([
      this.findAgent(scope),
      this.findConfig(scope),
      this.usage(scope),
    ]);
    return {
      agent: agent ? await this.toAgentView(scope, agent) : null,
      provider: this.toProviderView(config),
      entitled: entitlements.ai.enabled,
      providerConfigured: !!config?.encryptedApiKey,
      usage,
    };
  }

  /** Creates the workspace's agent on first save, then updates it. */
  public async save(scope: TenantScope, userId: string, input: UpsertAiAgentInput): Promise<AiAgentView> {
    await this.assertEntitled(scope);
    const existing = await this.findAgent(scope);
    const data = {
      ...(input.name === undefined ? {} : { name: input.name.trim() }),
      ...(input.description === undefined ? {} : { description: input.description?.trim() || null }),
      ...(input.systemInstructions === undefined ? {} : { systemInstructions: input.systemInstructions.trim() }),
      ...(input.tone === undefined ? {} : { tone: input.tone }),
      ...(input.fallbackMessage === undefined ? {} : { fallbackMessage: input.fallbackMessage.trim() }),
      ...(input.autoReplyEnabled === undefined ? {} : { autoReplyEnabled: input.autoReplyEnabled }),
      ...(input.handoverEnabled === undefined ? {} : { handoverEnabled: input.handoverEnabled }),
      ...(input.maxContextMessages === undefined ? {} : { maxContextMessages: input.maxContextMessages }),
    };

    const agent = existing
      ? await this.prisma.aiAgent.update({ where: { id: existing.id }, data })
      : await this.prisma.aiAgent.create({
          data: {
            ...scope,
            name: input.name?.trim() || 'AI Assistant',
            description: input.description?.trim() || null,
            systemInstructions: input.systemInstructions?.trim() ?? '',
            tone: input.tone ?? 'PROFESSIONAL',
            fallbackMessage: input.fallbackMessage?.trim() || DEFAULT_AI_FALLBACK_MESSAGE,
            autoReplyEnabled: input.autoReplyEnabled ?? true,
            handoverEnabled: input.handoverEnabled ?? true,
            maxContextMessages: input.maxContextMessages ?? AI_DEFAULT_CONTEXT_MESSAGES,
            // A new agent is always a draft: it answers nobody until the
            // workspace explicitly activates it.
            status: 'DRAFT',
            createdByUserId: userId,
          },
        });
    return this.toAgentView(scope, agent);
  }

  public async activate(scope: TenantScope): Promise<AiAgentView> {
    await this.assertEntitled(scope);
    const agent = await this.requireAgent(scope);
    const config = await this.findConfig(scope);
    if (!config?.encryptedApiKey) {
      throw new ConflictException('Connect an AI provider before activating the agent.');
    }
    const updated = await this.prisma.aiAgent.update({ where: { id: agent.id }, data: { status: 'ACTIVE' } });
    return this.toAgentView(scope, updated);
  }

  public async pause(scope: TenantScope): Promise<AiAgentView> {
    await this.assertEntitled(scope);
    const agent = await this.requireAgent(scope);
    const updated = await this.prisma.aiAgent.update({ where: { id: agent.id }, data: { status: 'PAUSED' } });
    return this.toAgentView(scope, updated);
  }

  // --- provider credentials ----------------------------------------------

  /**
   * Stores (or updates) the workspace's provider. The key is verified with a
   * live call before it is written, so a bad key is rejected at save time
   * rather than discovered on a customer's message.
   */
  public async saveProvider(
    scope: TenantScope,
    userId: string,
    input: SaveAiProviderInput,
  ): Promise<AiProviderSettingsView> {
    await this.assertEntitled(scope);
    const existing = await this.findConfig(scope);
    const model = input.model?.trim() || AI_PROVIDER_DEFAULT_MODEL[input.provider];

    if (!input.apiKey && !existing?.encryptedApiKey) {
      throw new BadRequestException('An API key is required to connect this provider.');
    }
    // Changing provider always requires a fresh key: the old one belongs to a
    // different vendor and must never be carried across.
    if (!input.apiKey && existing && existing.provider !== input.provider) {
      throw new BadRequestException('Enter an API key for the provider you are switching to.');
    }

    const config =
      existing ??
      (await this.prisma.aiProviderConfig.create({
        data: { ...scope, provider: input.provider, model, status: 'NOT_CONFIGURED', createdByUserId: userId },
      }));

    let stored: { encryptedApiKey?: string; apiKeyEncryptionMetadata?: Prisma.InputJsonValue; apiKeyMaskedHint?: string } = {};
    if (input.apiKey) {
      const verified = await this.verifyKey(input.provider, input.apiKey, model);
      if (verified) throw verified;
      stored = await this.cipher.encrypt(input.apiKey, scope.companyId, config.id);
    } else {
      const verified = await this.verifyStored(config, model);
      if (verified) throw verified;
    }

    const updated = await this.prisma.aiProviderConfig.update({
      where: { id: config.id },
      data: {
        provider: input.provider,
        model,
        ...stored,
        status: 'CONNECTED',
        lastVerifiedAt: new Date(),
        lastErrorCode: null,
      },
    });
    return this.toProviderView(updated);
  }

  /** Re-verifies the stored credentials without changing anything. */
  public async testProvider(scope: TenantScope): Promise<AiProviderSettingsView> {
    await this.assertEntitled(scope);
    const config = await this.findConfig(scope);
    if (!config?.encryptedApiKey) {
      throw new ConflictException('No AI provider is connected for this workspace.');
    }
    const failure = await this.verifyStored(config, config.model);
    const updated = await this.prisma.aiProviderConfig.update({
      where: { id: config.id },
      data: failure
        ? { status: 'ERROR', lastErrorCode: errorCodeOf(failure) }
        : { status: 'CONNECTED', lastVerifiedAt: new Date(), lastErrorCode: null },
    });
    if (failure) throw failure;
    return this.toProviderView(updated);
  }

  /**
   * Forgets the stored key. The agent is paused at the same time: an active
   * agent with no provider would fail on every customer message.
   */
  public async disconnectProvider(scope: TenantScope): Promise<AiProviderSettingsView> {
    await this.assertEntitled(scope);
    const config = await this.findConfig(scope);
    if (!config) throw new NotFoundException('No AI provider is connected.');
    const updated = await this.prisma.aiProviderConfig.update({
      where: { id: config.id },
      data: {
        encryptedApiKey: null,
        apiKeyEncryptionMetadata: Prisma.DbNull,
        apiKeyMaskedHint: null,
        status: 'NOT_CONFIGURED',
        lastVerifiedAt: null,
        lastErrorCode: null,
      },
    });
    await this.prisma.aiAgent.updateMany({ where: { ...scope, status: 'ACTIVE' }, data: { status: 'PAUSED' } });
    return this.toProviderView(updated);
  }

  private async verifyKey(
    provider: SaveAiProviderInput['provider'],
    apiKey: string,
    model: string,
  ): Promise<ConflictException | null> {
    try {
      await this.providers.fromKey(provider, apiKey).healthCheck(model);
      return null;
    } catch (error) {
      return providerConflict(error);
    }
  }

  private async verifyStored(config: AiProviderConfig, model: string): Promise<ConflictException | null> {
    try {
      const provider = await this.providers.create(config);
      await provider.healthCheck(model);
      return null;
    } catch (error) {
      return providerConflict(error);
    }
  }

  // --- generations and usage ---------------------------------------------

  public async listGenerations(scope: TenantScope, query: ListAiGenerationsQuery) {
    const where = { ...scope, ...(query.status ? { status: query.status } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.aiGeneration.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.aiGeneration.count({ where }),
    ]);
    const contactIds = [...new Set(rows.map((row) => row.contactId).filter((id): id is string => !!id))];
    const contacts = contactIds.length
      ? await this.prisma.contact.findMany({
          where: { ...scope, id: { in: contactIds } },
          select: { id: true, waId: true, displayName: true },
        })
      : [];
    const byId = new Map(contacts.map((contact) => [contact.id, contact]));

    const generations: AiGenerationView[] = rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: (row.action as AiGenerationView['action']) ?? null,
      contact: row.contactId ? byId.get(row.contactId) ?? null : null,
      conversationId: row.conversationId,
      // Previews only — the system prompt, provider payloads and credentials
      // are never stored and so can never be exposed here.
      inputPreview: row.inputPreview,
      outputPreview: row.outputPreview,
      provider: row.provider,
      model: row.model,
      promptTokens: row.promptTokens,
      completionTokens: row.completionTokens,
      totalTokens: row.totalTokens,
      latencyMs: row.latencyMs,
      errorCode: row.errorCode,
      handedOver: row.handedOver,
      createdAt: row.createdAt.toISOString(),
    }));
    return { generations, total, page: query.page, pageSize: query.pageSize };
  }

  /** Provider usage, tracked separately from the WhatsApp message quota. */
  public async usage(scope: TenantScope, now: Date = new Date()): Promise<AiUsageSummary> {
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [today, month] = await Promise.all([
      this.usageSince(scope, startOfDay),
      this.usageSince(scope, startOfMonth),
    ]);
    return { today, month };
  }

  private async usageSince(scope: TenantScope, since: Date): Promise<AiUsageBucket> {
    const where = { ...scope, createdAt: { gte: since } };
    const [aggregate, succeeded, failed] = await Promise.all([
      this.prisma.aiGeneration.aggregate({
        where,
        _count: { _all: true },
        _sum: { promptTokens: true, completionTokens: true, totalTokens: true },
        _avg: { latencyMs: true },
      }),
      this.prisma.aiGeneration.count({ where: { ...where, status: { in: ['REPLIED', 'HANDOVER', 'NO_REPLY'] } } }),
      this.prisma.aiGeneration.count({ where: { ...where, status: 'FAILED' } }),
    ]);
    return {
      requests: aggregate._count._all,
      succeeded,
      failed,
      promptTokens: aggregate._sum.promptTokens ?? 0,
      completionTokens: aggregate._sum.completionTokens ?? 0,
      totalTokens: aggregate._sum.totalTokens ?? 0,
      averageLatencyMs: aggregate._avg.latencyMs === null ? null : Math.round(aggregate._avg.latencyMs),
    };
  }

  // --- helpers ------------------------------------------------------------

  public findAgent(scope: TenantScope): Promise<AiAgent | null> {
    return this.prisma.aiAgent.findUnique({ where: { organizationId_companyId: scope } });
  }

  public async requireAgent(scope: TenantScope): Promise<AiAgent> {
    const agent = await this.findAgent(scope);
    if (!agent) throw new NotFoundException('This workspace has no AI agent yet.');
    return agent;
  }

  private findConfig(scope: TenantScope): Promise<AiProviderConfig | null> {
    return this.prisma.aiProviderConfig.findUnique({ where: { organizationId_companyId: scope } });
  }

  public async assertEntitled(scope: TenantScope): Promise<void> {
    const entitlements = await loadWorkspaceEntitlements(this.prisma, scope.organizationId, scope.companyId);
    const denial = aiDenial(entitlements);
    if (denial) throw entitlementForbidden(denial);
  }

  private async toAgentView(scope: TenantScope, agent: AiAgent): Promise<AiAgentView> {
    const [sources, chunks] = await Promise.all([
      this.prisma.knowledgeSource.count({ where: { ...scope, agentId: agent.id } }),
      this.prisma.knowledgeChunk.count({ where: { ...scope, agentId: agent.id } }),
    ]);
    return {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      status: agent.status,
      systemInstructions: agent.systemInstructions,
      tone: agent.tone,
      fallbackMessage: agent.fallbackMessage,
      autoReplyEnabled: agent.autoReplyEnabled,
      handoverEnabled: agent.handoverEnabled,
      maxContextMessages: agent.maxContextMessages,
      knowledgeSources: sources,
      knowledgeChunks: chunks,
      createdAt: agent.createdAt.toISOString(),
      updatedAt: agent.updatedAt.toISOString(),
    };
  }

  /** Never includes the key — only the hint computed at write time. */
  private toProviderView(config: AiProviderConfig | null): AiProviderSettingsView {
    if (!config) {
      return {
        provider: null,
        model: null,
        status: 'NOT_CONFIGURED',
        apiKeyMaskedHint: null,
        lastVerifiedAt: null,
        lastErrorCode: null,
        configured: false,
      };
    }
    return {
      provider: config.provider,
      model: config.model,
      status: config.status,
      apiKeyMaskedHint: config.apiKeyMaskedHint,
      lastVerifiedAt: config.lastVerifiedAt?.toISOString() ?? null,
      lastErrorCode: (config.lastErrorCode as AiErrorCode | null) ?? null,
      configured: !!config.encryptedApiKey,
    };
  }
}

function errorCodeOf(error: unknown): string | null {
  return error instanceof ConflictException
    ? ((error.getResponse() as { code?: string })?.code ?? null)
    : null;
}

/** Surfaces a provider failure as a 409 with the normalised code — never the vendor payload. */
function providerConflict(error: unknown): ConflictException {
  const code = error instanceof AiProviderError ? error.code : 'ai_internal_error';
  const message =
    error instanceof AiProviderError ? error.message : 'The AI provider could not be reached.';
  return new ConflictException({ statusCode: 409, code, message });
}
