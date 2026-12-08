import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { RequestWithActor } from './session.guard';

export interface RateLimitOptions {
  /** Max requests allowed within the window. */
  points: number;
  durationSeconds: number;
  /** Distinguishes buckets when several routes should share one guard config. */
  keyPrefix?: string;
}

export const RATE_LIMIT_KEY = 'rateLimitOptions';

export const RateLimit = (options: RateLimitOptions): MethodDecorator & ClassDecorator =>
  SetMetadata(RATE_LIMIT_KEY, options);

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Single-process, in-memory fixed-window limiter keyed by tenant (or IP for
 * public/unauthenticated routes like login/signup). Not used on the signed
 * Meta webhook POST — see meta-webhook-ingress.ts. This is a deliberate,
 * documented limitation: it does not coordinate across multiple instances.
 * A multi-instance production deployment needs a shared store (Redis)
 * instead — see docs/AUDIT_AND_BUILD_PLAN.md §15, which flags exactly this
 * gap in the WACRM reference audit.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private static readonly buckets = new Map<string, Bucket>();

  public constructor(private readonly reflector: Reflector) {}

  public canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.getAllAndOverride<RateLimitOptions | undefined>(RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!options) return true;

    const req = context.switchToHttp().getRequest<RequestWithActor>();
    const tenantKey = req.actor?.tenant
      ? `${req.actor.tenant.organizationId}:${req.actor.tenant.companyId}`
      : (req.ip ?? 'unknown');
    const routeKey = options.keyPrefix ?? `${context.getClass().name}.${String(context.getHandler().name)}`;
    const key = `${routeKey}:${tenantKey}`;

    const now = Date.now();
    const existing = RateLimitGuard.buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      RateLimitGuard.buckets.set(key, { count: 1, resetAt: now + options.durationSeconds * 1000 });
      return true;
    }

    if (existing.count >= options.points) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Too many requests. Please slow down.',
          retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    existing.count += 1;
    return true;
  }

  /** Test-only escape hatch so rate-limit state doesn't leak between test cases. */
  public static resetForTests(): void {
    RateLimitGuard.buckets.clear();
  }
}
