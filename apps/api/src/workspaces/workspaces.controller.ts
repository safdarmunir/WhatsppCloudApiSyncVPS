import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { workspaceSelectSchema } from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { CurrentActor } from '../common/current-actor.decorator';
import { AuditService } from '../audit/audit.service';
import { WorkspacesService } from './workspaces.service';
import type { RequestActor } from '@cloudvision/shared';

@Controller('workspaces')
@UseGuards(SessionGuard)
export class WorkspacesController {
  public constructor(
    private readonly workspacesService: WorkspacesService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  public async list(@CurrentActor() actor: RequestActor) {
    return this.workspacesService.listWorkspaces(actor.identity.userId);
  }

  @Post('select')
  @HttpCode(200)
  public async select(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = workspaceSelectSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('organizationId and companyId must both be valid UUIDs.');
    }

    const tenant = await this.workspacesService.selectWorkspace(
      actor.identity.userId,
      actor.identity.sessionId,
      parsed.data.organizationId,
      parsed.data.companyId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'workspace.selected',
      entityType: 'company',
      entityId: tenant.companyId,
      ipAddress: req.ip,
    });

    return { tenant };
  }
}
