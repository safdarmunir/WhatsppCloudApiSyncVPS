import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { hasPermission, type Permission } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { PERMISSION_KEY } from './permission.decorator';
import type { RequestWithActor } from './session.guard';

/** Must run after SessionGuard + TenantRequiredGuard. */
@Injectable()
export class PermissionGuard implements CanActivate {
  public constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const permission = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permission) return true;

    const req = context.switchToHttp().getRequest<RequestWithActor>();
    const tenant = req.actor?.tenant;
    if (!tenant || !req.actor) {
      throw new ForbiddenException('No active workspace.');
    }

    const overrides = await this.loadOverrides(
      tenant.organizationId,
      tenant.companyId,
      req.actor.identity.userId,
    );

    if (!hasPermission(tenant.role, permission, overrides)) {
      throw new ForbiddenException(`Missing permission: ${permission}`);
    }
    return true;
  }

  private async loadOverrides(organizationId: string, companyId: string, userId: string) {
    const membership = await this.prisma.companyMembership.findUnique({
      where: { organizationId_companyId_userId: { organizationId, companyId, userId } },
      include: { permissionOverrides: true },
    });
    return (
      membership?.permissionOverrides.map((override) => ({
        permission: override.permission,
        effect: override.effect,
      })) ?? []
    );
  }
}
