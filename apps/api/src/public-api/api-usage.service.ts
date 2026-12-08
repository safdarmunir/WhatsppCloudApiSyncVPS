import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import { RedisService } from '../common/redis.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Short-window limits for the public API. Keyed by API key id (and, for
 * failed authentication only, by client IP) — never by IP for authenticated
 * traffic, because many customers' integrations (n8n cloud, Zapier-like
 * platforms) share egress addresses.
 */
export interface PublicApiLimits {
  /** Requests per API key per window. */
  requestsPerWindow: number;
  windowSeconds: number;
  /** Failed authentication attempts per client IP per window before 429. */
  failedAuthPerWindow: number;
  /** Redis key namespace (tests isolate themselves with their own). */
  namespace: string;
}

export const PUBLIC_API_LIMITS = Symbol('PUBLIC_API_LIMITS');

export const DEFAULT_PUBLIC_API_LIMITS: PublicApiLimits = {
  requestsPerWindow: 120,
  windowSeconds: 60,
  failedAuthPerWindow: 60,
  namespace: 'v1',
};

export interface WindowResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Unix epoch seconds when the window resets. */
  resetAt: number;
}

export interface MonthlyUsageResult {
  allowed: boolean;
  limit: number;
  used: number;
  remaining: number;
  periodStart: Date;
  /** Unix epoch seconds of the next period start. */
  resetAt: number;
}

/** First day of the current calendar month, UTC — the unit of Plan.monthlyApiRequestLimit. */
export function currentUsagePeriod(now = new Date()): { start: Date; next: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, next };
}

@Injectable()
export class ApiUsageService {
  private readonly logger = new Logger(ApiUsageService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Inject(PUBLIC_API_LIMITS) private readonly limits: PublicApiLimits,
  ) {}

  private windowKey(kind: string, subject: string, now: number): { key: string; resetAt: number } {
    const windowMs = this.limits.windowSeconds * 1000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    return {
      key: `public-api:${this.limits.namespace}:${kind}:${subject}:${windowStart}`,
      resetAt: Math.floor((windowStart + windowMs) / 1000),
    };
  }

  /**
   * Fixed-window counter in Redis, shared by every API instance. If Redis is
   * unavailable the request is allowed (logged): the monthly allowance in
   * PostgreSQL still bounds total usage, and an outage of this protective
   * layer must not take the whole public API down.
   */
  public async hitKeyWindow(apiKeyId: string, now = Date.now()): Promise<WindowResult> {
    const { key, resetAt } = this.windowKey('key', apiKeyId, now);
    const count = await this.redis.tryRun(async (client) => {
      const [[, value]] = (await client
        .multi()
        .incr(key)
        .expire(key, this.limits.windowSeconds * 2)
        .exec()) as [[Error | null, number], [Error | null, number]];
      return value;
    });
    const limit = this.limits.requestsPerWindow;
    if (count === null) {
      this.logger.warn('Public API short-window limit skipped: Redis unavailable.');
      return { allowed: true, limit, remaining: limit, resetAt };
    }
    return { allowed: count <= limit, limit, remaining: Math.max(0, limit - count), resetAt };
  }

  /** True while this client IP is over the failed-authentication budget. */
  public async isAuthBlocked(ip: string, now = Date.now()): Promise<{ blocked: boolean; resetAt: number }> {
    const { key, resetAt } = this.windowKey('authfail', ip, now);
    const value = await this.redis.tryRun((client) => client.get(key));
    return { blocked: value !== null && Number(value) >= this.limits.failedAuthPerWindow, resetAt };
  }

  public async recordAuthFailure(ip: string, now = Date.now()): Promise<void> {
    const { key } = this.windowKey('authfail', ip, now);
    await this.redis.tryRun((client) => client.multi().incr(key).expire(key, this.limits.windowSeconds * 2).exec());
  }

  /**
   * Counts one request against the workspace's monthly allowance, atomically:
   * the increment only happens while the count is below the limit, in a
   * single statement, so concurrent requests on any number of instances
   * cannot exceed it. PostgreSQL is the record of usage.
   */
  public async consumeMonthly(
    organizationId: string,
    companyId: string,
    limit: number,
    now = new Date(),
  ): Promise<MonthlyUsageResult> {
    const { start, next } = currentUsagePeriod(now);
    const resetAt = Math.floor(next.getTime() / 1000);
    const periodStart = start.toISOString().slice(0, 10);

    if (limit <= 0) {
      return { allowed: false, limit, used: 0, remaining: 0, periodStart: start, resetAt };
    }

    const rows = await this.prisma.$queryRaw<Array<{ requestCount: number }>>(Prisma.sql`
      INSERT INTO "api_usage_periods" ("organization_id", "company_id", "period_start", "request_count", "updated_at")
      VALUES (${organizationId}::uuid, ${companyId}::uuid, ${periodStart}::date, 1, NOW())
      ON CONFLICT ("organization_id", "company_id", "period_start")
      DO UPDATE SET "request_count" = "api_usage_periods"."request_count" + 1, "updated_at" = NOW()
      WHERE "api_usage_periods"."request_count" < ${limit}
      RETURNING "request_count" AS "requestCount"
    `);
    const row = rows[0];
    if (!row) {
      return { allowed: false, limit, used: limit, remaining: 0, periodStart: start, resetAt };
    }
    const used = Number(row.requestCount);
    return { allowed: true, limit, used, remaining: Math.max(0, limit - used), periodStart: start, resetAt };
  }

  public async currentMonthlyUsage(organizationId: string, companyId: string, now = new Date()): Promise<number> {
    const { start } = currentUsagePeriod(now);
    const row = await this.prisma.apiUsagePeriod.findUnique({
      where: { organizationId_companyId_periodStart: { organizationId, companyId, periodStart: start } },
      select: { requestCount: true },
    });
    return row?.requestCount ?? 0;
  }
}
