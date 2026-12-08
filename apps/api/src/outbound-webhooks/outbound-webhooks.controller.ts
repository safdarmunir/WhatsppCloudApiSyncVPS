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
  createOutboundWebhookSchema,
  listOutboundWebhookDeliveriesQuerySchema,
  PERMISSIONS,
  updateOutboundWebhookSchema,
  type RequestActor,
} from '@cloudvision/shared';
import type { z, ZodTypeAny } from 'zod';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { OutboundWebhooksService, type TenantScope } from './outbound-webhooks.service';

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
 * Tenant-managed outbound webhook subscriptions (e.g. an n8n Webhook node).
 * The signing secret is returned only in the create and rotate-secret
 * responses, never again.
 */
@Controller('outbound-webhooks')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
@RequirePermission(PERMISSIONS.WEBHOOKS_MANAGE)
export class OutboundWebhooksController {
  public constructor(
    private readonly webhooks: OutboundWebhooksService,
    private readonly auditService: AuditService,
  ) {}

  @Post()
  @HttpCode(201)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'outbound-webhooks.create' })
  public async create(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const input = parse(createOutboundWebhookSchema, body);
    const result = await this.webhooks.create(scopeOf(actor), actor.identity.userId, input);
    await this.audit(actor, req, 'outbound_webhook.created', result.webhook.id, { events: result.webhook.events });
    return result;
  }

  @Get()
  public async list(@CurrentActor() actor: RequestActor) {
    return { webhooks: await this.webhooks.list(scopeOf(actor)) };
  }

  @Get(':id')
  public async get(@Param('id', new ParseUUIDPipe()) id: string, @CurrentActor() actor: RequestActor) {
    return { webhook: await this.webhooks.get(scopeOf(actor), id) };
  }

  @Patch(':id')
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'outbound-webhooks.update' })
  public async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const input = parse(updateOutboundWebhookSchema, body);
    const webhook = await this.webhooks.update(scopeOf(actor), id, input);
    await this.audit(actor, req, 'outbound_webhook.updated', id, { fields: Object.keys(input) });
    return { webhook };
  }

  @Delete(':id')
  @HttpCode(200)
  public async remove(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    await this.webhooks.remove(scopeOf(actor), id);
    await this.audit(actor, req, 'outbound_webhook.deleted', id, {});
    return { deleted: true };
  }

  @Post(':id/rotate-secret')
  @HttpCode(200)
  @RateLimit({ points: 10, durationSeconds: 60, keyPrefix: 'outbound-webhooks.rotate' })
  public async rotateSecret(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const result = await this.webhooks.rotateSecret(scopeOf(actor), id);
    await this.audit(actor, req, 'outbound_webhook.secret_rotated', id, {});
    return result;
  }

  @Post(':id/test')
  @HttpCode(202)
  @RateLimit({ points: 10, durationSeconds: 60, keyPrefix: 'outbound-webhooks.test' })
  public async sendTest(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const result = await this.webhooks.sendTest(scopeOf(actor), id);
    await this.audit(actor, req, 'outbound_webhook.test_sent', id, { eventId: result.eventId });
    return result;
  }

  private audit(
    actor: RequestActor,
    req: RequestWithActor,
    action: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ) {
    return this.auditService.record({
      ...scopeOf(actor),
      actorUserId: actor.identity.userId,
      action,
      entityType: 'outbound_webhook',
      entityId,
      ipAddress: req.ip,
      metadata,
    });
  }
}

/** Delivery history and manual retry for the caller's own company only. */
@Controller('outbound-webhook-deliveries')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
@RequirePermission(PERMISSIONS.WEBHOOKS_MANAGE)
export class OutboundWebhookDeliveriesController {
  public constructor(
    private readonly webhooks: OutboundWebhooksService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  public async list(@Query() query: unknown, @CurrentActor() actor: RequestActor) {
    return { deliveries: await this.webhooks.listDeliveries(scopeOf(actor), parse(listOutboundWebhookDeliveriesQuerySchema, query)) };
  }

  @Get(':id')
  public async get(@Param('id', new ParseUUIDPipe()) id: string, @CurrentActor() actor: RequestActor) {
    return { delivery: await this.webhooks.getDelivery(scopeOf(actor), id) };
  }

  @Post(':id/retry')
  @HttpCode(202)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'outbound-webhook-deliveries.retry' })
  public async retry(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const delivery = await this.webhooks.retryDelivery(scopeOf(actor), id);
    await this.auditService.record({
      ...scopeOf(actor),
      actorUserId: actor.identity.userId,
      action: 'outbound_webhook.delivery_retried',
      entityType: 'outbound_webhook_delivery',
      entityId: id,
      ipAddress: req.ip,
      metadata: { eventId: delivery.eventId },
    });
    return { delivery };
  }
}
