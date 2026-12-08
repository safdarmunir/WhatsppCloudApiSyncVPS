import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestWithActor } from './session.guard';

/**
 * Must run after SessionGuard + TenantRequiredGuard. Blocks Team, Contacts,
 * Inbox, Templates, and WhatsApp Integration access before a workspace has
 * been approved (see rule 7 of the Milestone 2 admin-approval spec) — a
 * defense-in-depth backstop alongside the frontend's own onboarding
 * redirect, so a hand-crafted API call can never reach these routes either.
 * reviewer@example.com and any workspace with no subscription row at all
 * (legacy data predating the approval system) pass through untouched.
 */
@Injectable()
export class WorkspaceApprovedGuard implements CanActivate {
  public constructor(private readonly prisma: PrismaService) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithActor>();
    if (!req.actor?.tenant) return true;
    if (req.actor.identity.reviewerBypass) return true;

    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: {
        organizationId_companyId: {
          organizationId: req.actor.tenant.organizationId,
          companyId: req.actor.tenant.companyId,
        },
      },
      select: { status: true },
    });
    if (!subscription) return true;

    if (subscription.status === 'PENDING_APPROVAL' || subscription.status === 'REJECTED') {
      throw new ForbiddenException('This workspace is awaiting Super Admin approval.');
    }
    return true;
  }
}
