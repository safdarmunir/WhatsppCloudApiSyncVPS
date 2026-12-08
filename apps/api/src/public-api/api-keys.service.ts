import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { ApiKey } from '@cloudvision/database';
import { generateApiKey, type CreateApiKeyInput, type UpdateApiKeyInput } from '@cloudvision/shared';
import { apiDenial, entitlementForbidden, loadWorkspaceEntitlements } from '../entitlements/plan-entitlements';
import { PrismaService } from '../prisma/prisma.service';
import { ApiUsageService, currentUsagePeriod } from './api-usage.service';

/** Non-revoked keys a workspace may hold at once — a safety cap, not a plan feature. */
export const MAX_API_KEYS_PER_WORKSPACE = 25;

export interface TenantScope {
  organizationId: string;
  companyId: string;
}

export type ApiKeyStatus = 'active' | 'disabled' | 'expired' | 'revoked';

export interface ApiKeySummary {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  status: ApiKeyStatus;
  expiresAt: string | null;
  lastUsedAt: string | null;
  rotatedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

function statusOf(key: ApiKey, now = Date.now()): ApiKeyStatus {
  if (key.revokedAt) return 'revoked';
  if (key.expiresAt && key.expiresAt.getTime() <= now) return 'expired';
  return key.isActive ? 'active' : 'disabled';
}

/** Never includes the key or its hash. */
export function toApiKeySummary(key: ApiKey): ApiKeySummary {
  return {
    id: key.id,
    name: key.name,
    prefix: key.keyPrefix,
    scopes: key.scopes,
    status: statusOf(key),
    expiresAt: iso(key.expiresAt),
    lastUsedAt: iso(key.lastUsedAt),
    rotatedAt: iso(key.rotatedAt),
    revokedAt: iso(key.revokedAt),
    createdAt: key.createdAt.toISOString(),
    updatedAt: key.updatedAt.toISOString(),
  };
}

/**
 * Session-authenticated management of a workspace's API keys. Every query is
 * scoped by the caller's organizationId + companyId; another tenant's key is
 * a 404. The plaintext key exists only in the create and rotate responses.
 */
@Injectable()
export class ApiKeysService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly apiUsage: ApiUsageService,
  ) {}

  public async create(
    scope: TenantScope,
    createdByUserId: string,
    input: CreateApiKeyInput,
  ): Promise<{ apiKey: ApiKeySummary; key: string }> {
    await this.assertApiEntitled(scope);
    const live = await this.prisma.apiKey.count({ where: { ...scope, revokedAt: null } });
    if (live >= MAX_API_KEYS_PER_WORKSPACE) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'api_key_limit_reached',
        message: `A workspace can hold up to ${MAX_API_KEYS_PER_WORKSPACE} API keys. Revoke an unused key first.`,
      });
    }
    const generated = generateApiKey();
    const row = await this.prisma.apiKey.create({
      data: {
        ...scope,
        name: input.name,
        scopes: input.scopes,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        keyPrefix: generated.keyPrefix,
        keyHash: generated.keyHash,
        createdByUserId,
      },
    });
    return { apiKey: toApiKeySummary(row), key: generated.key };
  }

  public async list(scope: TenantScope): Promise<ApiKeySummary[]> {
    const rows = await this.prisma.apiKey.findMany({ where: scope, orderBy: { createdAt: 'desc' } });
    return rows.map((row) => toApiKeySummary(row));
  }

  public async get(scope: TenantScope, id: string): Promise<ApiKeySummary> {
    return toApiKeySummary(await this.require(scope, id));
  }

  public async update(
    scope: TenantScope,
    id: string,
    input: UpdateApiKeyInput,
  ): Promise<{ apiKey: ApiKeySummary; previousScopes: string[] }> {
    const existing = await this.require(scope, id);
    if (existing.revokedAt) throw new ConflictException('A revoked API key cannot be changed.');
    if (input.isActive === true && !existing.isActive) await this.assertApiEntitled(scope);
    const row = await this.prisma.apiKey.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.scopes !== undefined ? { scopes: input.scopes } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    return { apiKey: toApiKeySummary(row), previousScopes: existing.scopes };
  }

  /** Terminal: the key stops authenticating immediately and can never be re-enabled. */
  public async revoke(scope: TenantScope, id: string, revokedByUserId: string): Promise<ApiKeySummary> {
    const existing = await this.require(scope, id);
    if (existing.revokedAt) return toApiKeySummary(existing);
    const row = await this.prisma.apiKey.update({
      where: { id: existing.id },
      data: { revokedAt: new Date(), revokedByUserId, isActive: false },
    });
    return toApiKeySummary(row);
  }

  /**
   * Replaces the secret on the same key record (same id, name and scopes).
   * The old secret stops working immediately — there is no overlap window, so
   * update the integration right after rotating.
   */
  public async rotate(scope: TenantScope, id: string): Promise<{ apiKey: ApiKeySummary; key: string }> {
    const existing = await this.require(scope, id);
    if (existing.revokedAt) throw new ConflictException('A revoked API key cannot be rotated. Create a new key.');
    const generated = generateApiKey();
    const row = await this.prisma.apiKey.update({
      where: { id: existing.id },
      data: { keyHash: generated.keyHash, keyPrefix: generated.keyPrefix, rotatedAt: new Date() },
    });
    return { apiKey: toApiKeySummary(row), key: generated.key };
  }

  /** What this workspace's plan allows, and how much of it is used. */
  public async usage(scope: TenantScope) {
    const entitlements = await loadWorkspaceEntitlements(this.prisma, scope.organizationId, scope.companyId);
    const { start, next } = currentUsagePeriod();
    const [used, webhooksConfigured] = await Promise.all([
      this.apiUsage.currentMonthlyUsage(scope.organizationId, scope.companyId),
      this.prisma.outboundWebhookSubscription.count({ where: { ...scope, deletedAt: null } }),
    ]);
    return {
      plan: entitlements.planCode ? { code: entitlements.planCode, name: entitlements.planName } : null,
      subscriptionStatus: entitlements.subscriptionStatus,
      api: {
        enabled: entitlements.api.enabled,
        monthlyRequestLimit: entitlements.api.monthlyRequestLimit,
        requestsThisPeriod: used,
        periodStart: start.toISOString(),
        periodResetsAt: next.toISOString(),
      },
      webhooks: {
        enabled: entitlements.webhooks.enabled,
        subscriptionLimit: entitlements.webhooks.subscriptionLimit,
        subscriptionsConfigured: webhooksConfigured,
      },
    };
  }

  private async require(scope: TenantScope, id: string): Promise<ApiKey> {
    const key = await this.prisma.apiKey.findUnique({ where: { organizationId_companyId_id: { ...scope, id } } });
    if (!key) throw new NotFoundException('API key not found.');
    return key;
  }

  private async assertApiEntitled(scope: TenantScope): Promise<void> {
    const denial = apiDenial(await loadWorkspaceEntitlements(this.prisma, scope.organizationId, scope.companyId));
    if (denial) throw entitlementForbidden(denial);
  }
}
