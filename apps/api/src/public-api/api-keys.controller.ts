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
  Req,
  UseGuards,
} from '@nestjs/common';
import { createApiKeySchema, PERMISSIONS, updateApiKeySchema, type RequestActor } from '@cloudvision/shared';
import type { z, ZodTypeAny } from 'zod';
import { AuditService } from '../audit/audit.service';
import { CurrentActor } from '../common/current-actor.decorator';
import { RequirePermission } from '../common/permission.decorator';
import { PermissionGuard } from '../common/permission.guard';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { ApiKeysService, type TenantScope } from './api-keys.service';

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
 * API key management. Session-authenticated and RBAC-protected — an API key
 * can never manage API keys. The plaintext key appears only in the create and
 * rotate responses.
 */
@Controller('api-keys')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
@RequirePermission(PERMISSIONS.API_KEYS_MANAGE)
export class ApiKeysController {
  public constructor(
    private readonly apiKeys: ApiKeysService,
    private readonly auditService: AuditService,
  ) {}

  @Post()
  @HttpCode(201)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'api-keys.create' })
  public async create(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const input = parse(createApiKeySchema, body);
    const result = await this.apiKeys.create(scopeOf(actor), actor.identity.userId, input);
    await this.audit(actor, req, 'api_key.created', result.apiKey.id, {
      name: result.apiKey.name,
      prefix: result.apiKey.prefix,
      scopes: result.apiKey.scopes,
      expiresAt: result.apiKey.expiresAt,
    });
    return result;
  }

  @Get()
  public async list(@CurrentActor() actor: RequestActor) {
    return { apiKeys: await this.apiKeys.list(scopeOf(actor)) };
  }

  /** Declared before :id so "usage" is never parsed as a key id. */
  @Get('usage')
  public async usage(@CurrentActor() actor: RequestActor) {
    return this.apiKeys.usage(scopeOf(actor));
  }

  @Get(':id')
  public async get(@Param('id', new ParseUUIDPipe()) id: string, @CurrentActor() actor: RequestActor) {
    return { apiKey: await this.apiKeys.get(scopeOf(actor), id) };
  }

  @Patch(':id')
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'api-keys.update' })
  public async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const input = parse(updateApiKeySchema, body);
    const { apiKey, previousScopes } = await this.apiKeys.update(scopeOf(actor), id, input);
    await this.audit(actor, req, 'api_key.updated', id, {
      fields: Object.keys(input),
      ...(input.scopes ? { scopesBefore: previousScopes, scopesAfter: apiKey.scopes } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
    });
    return { apiKey };
  }

  @Post(':id/revoke')
  @HttpCode(200)
  public async revoke(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const apiKey = await this.apiKeys.revoke(scopeOf(actor), id, actor.identity.userId);
    await this.audit(actor, req, 'api_key.revoked', id, { prefix: apiKey.prefix });
    return { apiKey };
  }

  @Post(':id/rotate')
  @HttpCode(200)
  @RateLimit({ points: 10, durationSeconds: 60, keyPrefix: 'api-keys.rotate' })
  public async rotate(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const result = await this.apiKeys.rotate(scopeOf(actor), id);
    await this.audit(actor, req, 'api_key.rotated', id, { prefix: result.apiKey.prefix });
    return result;
  }

  private audit(actor: RequestActor, req: RequestWithActor, action: string, entityId: string, metadata: Record<string, unknown>) {
    return this.auditService.record({
      ...scopeOf(actor),
      actorUserId: actor.identity.userId,
      action,
      entityType: 'api_key',
      entityId,
      ipAddress: req.ip,
      metadata,
    });
  }
}
