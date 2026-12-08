import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { hashApiKey, looksLikeApiKey, type ApiKeyScope } from '@cloudvision/shared';
import { apiDenial, ENTITLEMENT_DENIAL_MESSAGES, entitlementsFromSubscription } from '../entitlements/plan-entitlements';
import { enrichRequestContext } from '../common/logging/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { ApiUsageService } from './api-usage.service';

export const API_SCOPE_KEY = 'requiredApiScope';

/** The scope a /v1 route requires. Every /v1 route must declare one. */
export const RequireApiScope = (scope: ApiKeyScope): MethodDecorator => SetMetadata(API_SCOPE_KEY, scope);

/** The authenticated API client. The tenant comes from the key row and nothing else. */
export interface ApiClient {
  apiKeyId: string;
  organizationId: string;
  companyId: string;
  scopes: string[];
}

export type RequestWithApiClient = Request & { apiClient?: ApiClient };

/** lastUsedAt is written at most once per this interval per key. */
export const API_KEY_LAST_USED_WRITE_INTERVAL_MS = 60_000;

/**
 * Public API error. `code` is stable and machine-readable; the filter renders
 * it into the /v1 error envelope.
 */
export class PublicApiError extends HttpException {
  public constructor(
    status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super({ statusCode: status, code, message, ...(details ? { details } : {}) }, status);
  }
}

// One message for every authentication failure (missing, malformed, unknown,
// revoked, expired or disabled key), so a response never reveals whether a
// particular key exists.
const INVALID_KEY = 'A valid API key is required.';

/**
 * Authenticates /v1 requests with `Authorization: Bearer cv_live_...`.
 *
 * Order: failed-auth throttle → key lookup (by SHA-256 hash) → key state →
 * workspace subscription standing → plan API entitlement → scope → per-key
 * short window → monthly plan allowance → coalesced lastUsedAt. Nothing a
 * client sends can choose the tenant: organizationId/companyId come only from
 * the key row.
 *
 * Session tokens are never accepted here, and API keys are never accepted by
 * SessionGuard (a key hashes to no session), so the two schemes cannot be
 * confused.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly usage: ApiUsageService,
    private readonly reflector: Reflector,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithApiClient>();
    const res = context.switchToHttp().getResponse<Response>();
    const requiredScope = this.reflector.get<ApiKeyScope | undefined>(API_SCOPE_KEY, context.getHandler());
    if (!requiredScope) {
      // A route without a declared scope is a programming error: fail closed.
      throw new PublicApiError(HttpStatus.FORBIDDEN, 'insufficient_scope', 'This operation is not available to API keys.');
    }

    const ip = req.ip ?? 'unknown';
    const throttle = await this.usage.isAuthBlocked(ip);
    if (throttle.blocked) {
      res.setHeader('Retry-After', String(Math.max(1, throttle.resetAt - Math.floor(Date.now() / 1000))));
      throw new PublicApiError(HttpStatus.TOO_MANY_REQUESTS, 'too_many_failed_attempts', 'Too many failed authentication attempts. Try again later.');
    }

    const header = req.headers.authorization;
    const key = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const now = new Date();

    const row = looksLikeApiKey(key)
      ? await this.prisma.apiKey.findUnique({
          where: { keyHash: hashApiKey(key) },
          include: { company: { select: { subscription: { include: { plan: true } } } } },
        })
      : null;
    if (!row || !row.isActive || row.revokedAt || (row.expiresAt && row.expiresAt.getTime() <= now.getTime())) {
      await this.usage.recordAuthFailure(ip);
      throw new PublicApiError(HttpStatus.UNAUTHORIZED, 'invalid_api_key', INVALID_KEY);
    }

    enrichRequestContext({ organizationId: row.organizationId, companyId: row.companyId });

    const entitlements = entitlementsFromSubscription(row.company.subscription);
    const denial = apiDenial(entitlements);
    if (denial) {
      throw new PublicApiError(HttpStatus.FORBIDDEN, denial, ENTITLEMENT_DENIAL_MESSAGES[denial]);
    }

    if (!row.scopes.includes(requiredScope)) {
      throw new PublicApiError(HttpStatus.FORBIDDEN, 'insufficient_scope', `This API key does not have the "${requiredScope}" scope.`);
    }

    const window = await this.usage.hitKeyWindow(row.id);
    res.setHeader('X-RateLimit-Limit', String(window.limit));
    res.setHeader('X-RateLimit-Remaining', String(window.remaining));
    res.setHeader('X-RateLimit-Reset', String(window.resetAt));
    if (!window.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, window.resetAt - Math.floor(Date.now() / 1000))));
      throw new PublicApiError(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited', 'Too many requests for this API key. Slow down and retry after the reset time.');
    }

    const monthly = await this.usage.consumeMonthly(row.organizationId, row.companyId, entitlements.api.monthlyRequestLimit, now);
    res.setHeader('X-Monthly-Quota-Limit', String(monthly.limit));
    res.setHeader('X-Monthly-Quota-Remaining', String(monthly.remaining));
    res.setHeader('X-Monthly-Quota-Reset', String(monthly.resetAt));
    if (!monthly.allowed) {
      throw new PublicApiError(
        HttpStatus.TOO_MANY_REQUESTS,
        'monthly_quota_exceeded',
        'This workspace has used its monthly API request allowance. It resets at the start of next month (UTC) or with a plan upgrade.',
      );
    }

    // Coalesced: at most one write per key per interval rather than one per
    // request. Decided from the value already loaded, so a fresh key costs no
    // extra round trip; the conditional WHERE keeps concurrent instances from
    // all writing when it is stale.
    if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= API_KEY_LAST_USED_WRITE_INTERVAL_MS) {
      await this.prisma.apiKey.updateMany({
        where: {
          id: row.id,
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(now.getTime() - API_KEY_LAST_USED_WRITE_INTERVAL_MS) } }],
        },
        data: { lastUsedAt: now },
      });
    }

    req.apiClient = {
      apiKeyId: row.id,
      organizationId: row.organizationId,
      companyId: row.companyId,
      scopes: row.scopes,
    };
    return true;
  }
}
