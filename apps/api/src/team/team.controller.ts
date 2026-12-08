import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { createTeamMemberSchema, PERMISSIONS, updateTeamMemberSchema, type RequestActor } from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { TeamService } from './team.service';

@Controller('team')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
export class TeamController {
  public constructor(
    private readonly teamService: TeamService,
    private readonly auditService: AuditService,
  ) {}

  @Get('stats')
  @RequirePermission(PERMISSIONS.TEAM_VIEW)
  public async stats(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    return this.teamService.getStats(tenant.organizationId, tenant.companyId);
  }

  @Get('members')
  @RequirePermission(PERMISSIONS.TEAM_VIEW)
  public async listMembers(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const members = await this.teamService.listMembers(tenant.organizationId, tenant.companyId);
    return { members };
  }

  @Post('members')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEAM_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'team.create' })
  public async createMember(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = createTeamMemberSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const member = await this.teamService.createMember({
      organizationId: tenant.organizationId,
      actorUserId: actor.identity.userId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'team.member_created',
      entityType: 'user',
      entityId: member.userId,
      ipAddress: req.ip,
      metadata: { email: member.email, workspaceIds: parsed.data.workspaceIds },
    });

    return { member };
  }

  @Patch('members/:userId')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEAM_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'team.update' })
  public async updateMember(
    @Param('userId') userId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = updateTeamMemberSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const member = await this.teamService.updateMember({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      // Session-derived (see resolveTenantContext) — never client-supplied,
      // so the privilege ceiling cannot be inflated from the request.
      actorRole: tenant.role,
      targetUserId: userId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'team.member_updated',
      entityType: 'user',
      entityId: userId,
      ipAddress: req.ip,
      metadata: { fields: Object.keys(parsed.data) },
    });

    return { member };
  }

  @Post('members/:userId/suspend')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEAM_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'team.suspend' })
  public async suspend(
    @Param('userId') userId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const member = await this.teamService.suspendMember(
      tenant.organizationId,
      tenant.companyId,
      actor.identity.userId,
      userId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'team.member_suspended',
      entityType: 'user',
      entityId: userId,
      ipAddress: req.ip,
    });

    return { member };
  }

  @Post('members/:userId/reactivate')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEAM_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'team.reactivate' })
  public async reactivate(
    @Param('userId') userId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const member = await this.teamService.reactivateMember(
      tenant.organizationId,
      tenant.companyId,
      actor.identity.userId,
      userId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'team.member_reactivated',
      entityType: 'user',
      entityId: userId,
      ipAddress: req.ip,
    });

    return { member };
  }

  /**
   * Removes the member from exactly one workspace (deletes that
   * CompanyMembership only — never the User, never their other workspace
   * memberships). :companyId need not be the caller's currently-selected
   * workspace; TeamService revalidates the caller can actually reach it.
   */
  @Delete('members/:userId/workspaces/:companyId')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEAM_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'team.remove' })
  public async removeFromWorkspace(
    @Param('userId') userId: string,
    @Param('companyId') companyId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    await this.teamService.removeFromWorkspace(tenant.organizationId, actor.identity.userId, userId, companyId);

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'team.member_removed_from_workspace',
      entityType: 'user',
      entityId: userId,
      ipAddress: req.ip,
      metadata: { removedFromCompanyId: companyId },
    });

    return { removed: true };
  }
}
