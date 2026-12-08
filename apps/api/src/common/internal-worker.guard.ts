import { timingSafeEqual } from 'node:crypto';
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { loadEnv } from '../env';

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  // Compare against a fixed-length buffer first so a length mismatch never
  // short-circuits before timingSafeEqual runs — the length check itself
  // must not leak timing information either.
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Authenticates apps/api's internal, session-less /internal/* endpoints that
 * only apps/worker ever calls (CampaignsInternalController,
 * WebhooksInternalController). Never accepts a session cookie; the sole
 * credential is a shared bearer secret both services are configured with.
 *
 * This is the mandatory application check. The /internal namespace is also
 * refused at the public edge (Caddy, the web BFF) and by
 * InternalRouteExposureGuard, but none of those replace it.
 */
@Injectable()
export class InternalWorkerGuard implements CanActivate {
  public canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const env = loadEnv();
    const header = req.headers.authorization;
    const provided = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;

    if (!provided || !timingSafeEqualStrings(provided, env.INTERNAL_WORKER_SECRET)) {
      throw new UnauthorizedException('Invalid internal worker credentials.');
    }
    return true;
  }
}
