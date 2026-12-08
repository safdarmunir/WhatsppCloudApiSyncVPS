import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { createWhatsAppTemplateSchema, PERMISSIONS, sendTemplateMessageSchema, type RequestActor } from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { TemplatesService } from './templates.service';

@Controller('templates')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
export class TemplatesController {
  public constructor(
    private readonly templatesService: TemplatesService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.TEMPLATES_VIEW)
  public async list(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const templates = await this.templatesService.listTemplates(tenant.organizationId, tenant.companyId);
    return { templates };
  }

  @Get(':templateId')
  @RequirePermission(PERMISSIONS.TEMPLATES_VIEW)
  public async get(@Param('templateId') templateId: string, @CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const template = await this.templatesService.getTemplateById(tenant.organizationId, tenant.companyId, templateId);
    return { template };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.TEMPLATES_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'templates.create' })
  public async create(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const parsed = createWhatsAppTemplateSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const template = await this.templatesService.createDraft({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      createdByUserId: actor.identity.userId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'templates.draft_created',
      entityType: 'whatsapp_template',
      entityId: template.id,
      ipAddress: req.ip,
      metadata: { name: template.name, language: template.language, category: template.category },
    });

    return { template };
  }

  @Post(':templateId/submit')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEMPLATES_MANAGE)
  @RateLimit({ points: 10, durationSeconds: 60, keyPrefix: 'templates.submit' })
  public async submit(
    @Param('templateId') templateId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const template = await this.templatesService.submitTemplate({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      templateId,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'templates.submitted',
      entityType: 'whatsapp_template',
      entityId: template.id,
      ipAddress: req.ip,
      metadata: { name: template.name, language: template.language, status: template.status },
    });

    return { template };
  }

  @Post(':templateId/refresh')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEMPLATES_VIEW)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'templates.refresh' })
  public async refresh(@Param('templateId') templateId: string, @CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const template = await this.templatesService.refreshTemplateStatus({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      templateId,
    });
    return { template };
  }

  @Post(':templateId/duplicate')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.TEMPLATES_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'templates.duplicate' })
  public async duplicate(
    @Param('templateId') templateId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const template = await this.templatesService.duplicateTemplate({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      templateId,
      createdByUserId: actor.identity.userId,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'templates.duplicated',
      entityType: 'whatsapp_template',
      entityId: template.id,
      ipAddress: req.ip,
      metadata: { name: template.name, sourceTemplateId: templateId },
    });

    return { template };
  }

  @Delete(':templateId')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEMPLATES_MANAGE)
  public async remove(
    @Param('templateId') templateId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const result = await this.templatesService.deleteTemplate(tenant.organizationId, tenant.companyId, templateId);

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'templates.deleted',
      entityType: 'whatsapp_template',
      entityId: templateId,
      ipAddress: req.ip,
      // Operational facts only — never the access token used for the Meta call.
      metadata: { name: result.name, language: result.language, deletedFrom: result.deletedFrom },
    });

    return { success: true };
  }

  @Post('sync')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.TEMPLATES_SYNC)
  @RateLimit({ points: 5, durationSeconds: 60, keyPrefix: 'templates.sync' })
  public async sync(@CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    const result = await this.templatesService.syncTemplates(tenant.organizationId, tenant.companyId);

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'templates.synced',
      entityType: 'whatsapp_template',
      ipAddress: req.ip,
      metadata: { syncedCount: result.syncedCount },
    });

    return result;
  }

  @Post('send')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.MESSAGES_SEND)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'templates.send' })
  public async send(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = sendTemplateMessageSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const message = await this.templatesService.sendTemplate({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      createdByUserId: actor.identity.userId,
      // A signed-in teammate sending from the Templates page.
      source: 'HUMAN_INBOX',
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'messages.template_sent',
      entityType: 'message',
      entityId: message.id,
      ipAddress: req.ip,
      // Non-secret operational identifiers only — never tokens/message bodies.
      metadata: { templateName: parsed.data.templateName, language: parsed.data.language },
    });

    return { message };
  }
}
