import {
  BadRequestException,
  Body,
  Controller,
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
import type { z, ZodTypeAny } from 'zod';
import {
  createAutomationSchema,
  listAutomationRunsQuerySchema,
  PERMISSIONS,
  updateAutomationSchema,
  type RequestActor,
} from '@cloudvision/shared';
import { CurrentActor } from '../common/current-actor.decorator';
import { RequirePermission } from '../common/permission.decorator';
import { PermissionGuard } from '../common/permission.guard';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { AuditService } from '../audit/audit.service';
import { AutomationsService, type TenantScope } from './automations.service';

function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
  }
  return parsed.data;
}

function scopeOf(actor: RequestActor): TenantScope {
  const tenant = actor.tenant!;
  return { organizationId: tenant.organizationId, companyId: tenant.companyId };
}

/**
 * Tenant-managed automations (Flow Builder).
 *
 * Reads need AUTOMATIONS_VIEW; every write needs AUTOMATIONS_MANAGE, because
 * publishing one lets the workspace send WhatsApp messages with no human in
 * the loop.
 */
@Controller('automations')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
@RequirePermission(PERMISSIONS.AUTOMATIONS_VIEW)
export class AutomationsController {
  public constructor(
    private readonly automations: AutomationsService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  public async list(@CurrentActor() actor: RequestActor, @Query('includeArchived') includeArchived?: string) {
    return this.automations.list(scopeOf(actor), 1, 50, includeArchived === 'true');
  }

  @Get(':id')
  public async get(@Param('id', new ParseUUIDPipe()) id: string, @CurrentActor() actor: RequestActor) {
    return { automation: await this.automations.get(scopeOf(actor), id) };
  }

  @Get(':id/runs')
  public async runs(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    return this.automations.listRuns(scopeOf(actor), id, parse(listAutomationRunsQuerySchema, query ?? {}));
  }

  @Get(':id/runs/:runId')
  public async run(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('runId', new ParseUUIDPipe()) runId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    return { run: await this.automations.getRun(scopeOf(actor), id, runId) };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'automations.create' })
  public async create(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const input = parse(createAutomationSchema, body);
    const automation = await this.automations.create(scopeOf(actor), actor.identity.userId, input);
    await this.audit(actor, req, 'automation.created', automation.id, { name: automation.name });
    return { automation };
  }

  @Patch(':id')
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  @RateLimit({ points: 120, durationSeconds: 60, keyPrefix: 'automations.update' })
  public async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const input = parse(updateAutomationSchema, body);
    const automation = await this.automations.update(scopeOf(actor), id, input);
    await this.audit(actor, req, 'automation.updated', id, { fields: Object.keys(input) });
    return { automation };
  }

  @Post(':id/publish')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'automations.publish' })
  public async publish(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const automation = await this.automations.publish(scopeOf(actor), id, actor.identity.userId);
    await this.audit(actor, req, 'automation.published', id, { version: automation.publishedVersion });
    return { automation };
  }

  @Post(':id/activate')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'automations.activate' })
  public async activate(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const automation = await this.automations.activate(scopeOf(actor), id, actor.identity.userId);
    await this.audit(actor, req, 'automation.activated', id, { version: automation.publishedVersion });
    return { automation };
  }

  @Post(':id/pause')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  public async pause(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const automation = await this.automations.pause(scopeOf(actor), id);
    await this.audit(actor, req, 'automation.paused', id, {});
    return { automation };
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  public async archive(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const automation = await this.automations.archive(scopeOf(actor), id);
    await this.audit(actor, req, 'automation.archived', id, {});
    return { automation };
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  public async restore(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const automation = await this.automations.restore(scopeOf(actor), id);
    await this.audit(actor, req, 'automation.restored', id, {});
    return { automation };
  }

  @Post(':id/duplicate')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'automations.duplicate' })
  public async duplicate(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const automation = await this.automations.duplicate(scopeOf(actor), id, actor.identity.userId);
    await this.audit(actor, req, 'automation.duplicated', automation.id, { from: id });
    return { automation };
  }

  @Post(':id/cancel-runs')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AUTOMATIONS_MANAGE)
  public async cancelRuns(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const result = await this.automations.cancelActiveRuns(scopeOf(actor), id);
    await this.audit(actor, req, 'automation.runs_cancelled', id, result);
    return result;
  }

  private audit(
    actor: RequestActor,
    req: RequestWithActor,
    action: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const tenant = actor.tenant!;
    return this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action,
      entityType: 'automation',
      entityId,
      ipAddress: req.ip ?? null,
      metadata,
    });
  }
}
