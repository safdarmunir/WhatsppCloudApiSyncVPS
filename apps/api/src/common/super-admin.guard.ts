import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { RequestWithActor } from './session.guard';

/**
 * Must run after SessionGuard. Platform-level check only — deliberately
 * never consults workspace membership/role (MembershipRole/PERMISSIONS),
 * which is what keeps SUPER_ADMIN from automatically gaining any
 * workspace message access. See PlatformRole in packages/shared.
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  public canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RequestWithActor>();
    if (!req.actor || req.actor.identity.platformRole !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Super Admin access required.');
    }
    return true;
  }
}
