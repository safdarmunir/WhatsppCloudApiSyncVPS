import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { createGroupSchema, PERMISSIONS, type RequestActor } from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { GroupsService } from './groups.service';

@Controller('groups')
@UseGuards(
  SessionGuard,
  TenantRequiredGuard,
  WorkspaceApprovedGuard,
  PermissionGuard,
  RateLimitGuard,
)
export class GroupsController {
  public constructor(
    private readonly groupsService: GroupsService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.CONTACTS_VIEW)
  public async list(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const groups = await this.groupsService.list(tenant.organizationId, tenant.companyId);
    return { groups };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.CONTACTS_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'groups.create' })
  public async create(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = createGroupSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const group = await this.groupsService.create(
      tenant.organizationId,
      tenant.companyId,
      actor.identity.userId,
      parsed.data,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'groups.created',
      entityType: 'group',
      entityId: group.id,
      ipAddress: req.ip,
      metadata: { name: group.name },
    });

    return { group };
  }

  @Get(':groupId/campaign-eligibility')
  @RequirePermission(PERMISSIONS.CONTACTS_VIEW)
  public async campaignEligibility(
    @Param('groupId', new ParseUUIDPipe()) groupId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    const tenant = actor.tenant!;
    const eligibility = await this.groupsService.getCampaignEligibility(
      tenant.organizationId,
      tenant.companyId,
      groupId,
    );
    return { eligibility };
  }
}
