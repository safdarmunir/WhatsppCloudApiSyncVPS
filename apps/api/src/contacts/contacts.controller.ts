import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  createContactSchema,
  importContactsSchema,
  listContactsQuerySchema,
  updateContactSchema,
  PERMISSIONS,
  type RequestActor,
} from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { ContactQuotaService } from '../entitlements/contact-quota.service';
import { ContactsService } from './contacts.service';
import { ContactImportService } from './contact-import.service';

@Controller('contacts')
@UseGuards(
  SessionGuard,
  TenantRequiredGuard,
  WorkspaceApprovedGuard,
  PermissionGuard,
  RateLimitGuard,
)
export class ContactsController {
  public constructor(
    private readonly contactsService: ContactsService,
    private readonly contactImportService: ContactImportService,
    private readonly auditService: AuditService,
    private readonly contactQuota: ContactQuotaService,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.CONTACTS_VIEW)
  public async list(@Query() query: unknown, @CurrentActor() actor: RequestActor) {
    const parsed = listContactsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    return this.contactsService.list(tenant.organizationId, tenant.companyId, parsed.data);
  }

  /**
   * Where this workspace stands against `Plan.contactLimit` — read-only,
   * and declared before `:contactId` so "usage" is never parsed as an id.
   * `limit`/`remaining` are null on a workspace with no subscription row
   * (unlimited), and `remaining` never goes negative even when inbound
   * contacts have carried `used` past `limit`.
   */
  @Get('usage')
  @RequirePermission(PERMISSIONS.CONTACTS_VIEW)
  public async usage(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const usage = await this.contactQuota.snapshot(tenant.organizationId, tenant.companyId);
    return { usage };
  }

  @Get(':contactId')
  @RequirePermission(PERMISSIONS.CONTACTS_VIEW)
  public async getOne(
    @Param('contactId', new ParseUUIDPipe()) contactId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    const tenant = actor.tenant!;
    const contact = await this.contactsService.get(
      tenant.organizationId,
      tenant.companyId,
      contactId,
    );
    return { contact };
  }

  @Get(':contactId/campaign-history')
  @RequirePermission(PERMISSIONS.CONTACTS_VIEW)
  public async campaignHistory(
    @Param('contactId', new ParseUUIDPipe()) contactId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    const tenant = actor.tenant!;
    const history = await this.contactsService.getCampaignHistory(
      tenant.organizationId,
      tenant.companyId,
      contactId,
    );
    return { history };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.CONTACTS_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'contacts.create' })
  public async create(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = createContactSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const contact = await this.contactsService.create({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      createdByUserId: actor.identity.userId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'contacts.created',
      entityType: 'contact',
      entityId: contact.id,
      ipAddress: req.ip,
      metadata: { waId: contact.waId },
    });

    return { contact };
  }

  @Patch(':contactId')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CONTACTS_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'contacts.update' })
  public async update(
    @Param('contactId', new ParseUUIDPipe()) contactId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = updateContactSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const contact = await this.contactsService.update({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      contactId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'contacts.updated',
      entityType: 'contact',
      entityId: contact.id,
      ipAddress: req.ip,
      metadata: { waId: contact.waId },
    });

    return { contact };
  }

  @Delete(':contactId')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CONTACTS_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'contacts.delete' })
  public async remove(
    @Param('contactId', new ParseUUIDPipe()) contactId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    await this.contactsService.delete(tenant.organizationId, tenant.companyId, contactId);

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'contacts.deleted',
      entityType: 'contact',
      entityId: contactId,
      ipAddress: req.ip,
    });

    return { success: true };
  }

  @Post('import')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CONTACTS_MANAGE)
  @RateLimit({ points: 5, durationSeconds: 60, keyPrefix: 'contacts.import' })
  public async import(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = importContactsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const result = await this.contactImportService.processImport({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      input: parsed.data,
    });

    if (!parsed.data.dryRun) {
      await this.auditService.record({
        organizationId: tenant.organizationId,
        companyId: tenant.companyId,
        actorUserId: actor.identity.userId,
        action: 'contacts.imported',
        entityType: 'group',
        entityId: result.groupId,
        ipAddress: req.ip,
        metadata: { ...result.summary, groupId: result.groupId, groupName: result.groupName },
      });
    }

    return { result };
  }
}
