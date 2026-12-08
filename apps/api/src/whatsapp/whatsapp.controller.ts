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
import {
  embeddedSignupCallbackSchema,
  hostedEmbeddedSignupCallbackSchema,
  manualWhatsAppSetupSchema,
  PERMISSIONS,
  type RequestActor,
} from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { AuditService } from '../audit/audit.service';
import { WhatsAppConnectionService } from './whatsapp-connection.service';

@Controller('whatsapp/connection')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard)
export class WhatsAppController {
  public constructor(
    private readonly connectionService: WhatsAppConnectionService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.WHATSAPP_VIEW_CONNECTION)
  public async getConnection(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const connection = await this.connectionService.getConnectionSummary(
      tenant.organizationId,
      tenant.companyId,
    );
    return { connection };
  }

  @Get('embedded-signup')
  @RequirePermission(PERMISSIONS.WHATSAPP_VIEW_CONNECTION)
  public getEmbeddedSignupAvailability() {
    return this.connectionService.getEmbeddedSignupAvailability();
  }

  @Post('embedded-signup/callback')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.WHATSAPP_EMBEDDED_SIGNUP)
  public async completeEmbeddedSignup(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = embeddedSignupCallbackSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const connection = await this.connectionService.completeEmbeddedSignup({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      createdByUserId: actor.identity.userId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'whatsapp_connection.embedded_signup_completed',
      entityType: 'whatsapp_connection',
      entityId: connection.id,
      ipAddress: req.ip,
      // Never include the code or token — only non-secret identifiers.
      metadata: { phoneNumberId: parsed.data.phoneNumberId, wabaId: parsed.data.wabaId },
    });

    return { connection };
  }

  /**
   * Completion callback for the Meta-hosted Embedded Signup link
   * (business.facebook.com/messaging/whatsapp/onboard). Separate route and
   * schema from the JS-SDK `/callback` above — this flow's postMessage
   * payload never reliably includes a per-customer OAuth code, so
   * `phoneNumberId`/`code` are optional here (see
   * WhatsAppConnectionService.completeHostedEmbeddedSignup).
   */
  @Post('embedded-signup/hosted-complete')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.WHATSAPP_EMBEDDED_SIGNUP)
  public async completeHostedEmbeddedSignup(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = hostedEmbeddedSignupCallbackSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const connection = await this.connectionService.completeHostedEmbeddedSignup({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      createdByUserId: actor.identity.userId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'whatsapp_connection.hosted_embedded_signup_completed',
      entityType: 'whatsapp_connection',
      entityId: connection.id,
      ipAddress: req.ip,
      // Never the code or token — only non-secret identifiers.
      metadata: { wabaId: parsed.data.wabaId, phoneNumberId: connection.phoneNumberId },
    });

    return { connection };
  }

  @Post('manual/verify')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.WHATSAPP_MANUAL_SETUP)
  public async verifyManual(@Body() body: unknown) {
    const parsed = manualWhatsAppSetupSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    return this.connectionService.verifyManualCredentials(parsed.data);
  }

  @Post('manual')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.WHATSAPP_MANUAL_SETUP)
  public async saveManual(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = manualWhatsAppSetupSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const connection = await this.connectionService.saveManualConnection({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      createdByUserId: actor.identity.userId,
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'whatsapp_connection.manual_saved',
      entityType: 'whatsapp_connection',
      entityId: connection.id,
      ipAddress: req.ip,
      // Never include token material — only non-secret identifiers.
      metadata: { phoneNumberId: parsed.data.phoneNumberId, wabaId: parsed.data.wabaId },
    });

    return { connection };
  }

  @Post('check')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.WHATSAPP_MANUAL_SETUP)
  public async check(@CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    const connection = await this.connectionService.checkConnection(
      tenant.organizationId,
      tenant.companyId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'whatsapp_connection.checked',
      entityType: 'whatsapp_connection',
      entityId: connection.id,
      ipAddress: req.ip,
      metadata: { status: connection.status },
    });

    return { connection };
  }

  @Post('reconnect')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.WHATSAPP_MANUAL_SETUP)
  public async reconnect(@CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    const connection = await this.connectionService.prepareReconnect(
      tenant.organizationId,
      tenant.companyId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'whatsapp_connection.reconnect_prepared',
      entityType: 'whatsapp_connection',
      entityId: connection.id,
      ipAddress: req.ip,
    });

    return { connection };
  }
}
