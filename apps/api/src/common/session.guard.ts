import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import {
  hashSessionToken,
  type AuthenticatedIdentity,
  type RequestActor,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { loadEnv } from '../env';
import { isPlatformAdministrator, resolveTenantContext } from './tenant-resolution';
import { enrichRequestContext } from './logging/request-context';

export type RequestWithActor = Request & { actor?: RequestActor };

/**
 * The web client authenticates via the httpOnly session cookie (never
 * readable by its own JS — see cookie.util.ts). Native clients (mobile)
 * cannot store or replay an httpOnly cookie, so they instead receive the raw
 * token in the login/signup response body (see auth.controller.ts's
 * mobile-client branch) and replay it as `Authorization: Bearer <token>`.
 * Both paths resolve to the exact same Session row via the same
 * hashSessionToken lookup below — this is not a second auth system, just a
 * second place the same opaque token can arrive from.
 */
function extractToken(req: Request, cookieName: string): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice('Bearer '.length).trim();
    if (bearerToken) return bearerToken;
  }

  const cookieToken = req.cookies?.[cookieName];
  return typeof cookieToken === 'string' && cookieToken ? cookieToken : null;
}

@Injectable()
export class SessionGuard implements CanActivate {
  public constructor(private readonly prisma: PrismaService) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithActor>();
    const env = loadEnv();
    const token = extractToken(req, env.SESSION_COOKIE_NAME);

    if (!token) {
      throw new UnauthorizedException('Not authenticated.');
    }

    const tokenHash = hashSessionToken(token);
    const session = await this.prisma.session.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException('Session expired or invalid.');
    }

    await this.prisma.session.update({
      where: { id: session.id },
      data: { lastUsedAt: new Date() },
    });

    const platformAdmin = await isPlatformAdministrator(this.prisma, session.userId);

    const identity: AuthenticatedIdentity = {
      userId: session.userId,
      sessionId: session.id,
      email: session.user.email,
      displayName: session.user.displayName,
      isPlatformAdministrator: platformAdmin,
      platformRole: session.user.platformRole,
      reviewerBypass: session.user.reviewerBypass,
    };

    const tenant =
      session.activeOrganizationId && session.activeCompanyId
        ? await resolveTenantContext(
            this.prisma,
            session.userId,
            session.activeOrganizationId,
            session.activeCompanyId,
            platformAdmin,
          )
        : null;

    req.actor = { identity, tenant };

    // Attach the resolved actor to the correlation context so every log line
    // for the rest of this request is attributable. Identifiers only — never
    // the email, the token, or anything from the session row.
    enrichRequestContext({
      userId: identity.userId,
      organizationId: tenant?.organizationId,
      companyId: tenant?.companyId,
    });

    return true;
  }
}
