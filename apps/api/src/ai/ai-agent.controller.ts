import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { z, ZodTypeAny } from 'zod';
import {
  createFaqKnowledgeSchema,
  createTextKnowledgeSchema,
  KNOWLEDGE_PDF_MAX_BYTES,
  listAiGenerationsQuerySchema,
  PERMISSIONS,
  saveAiProviderSchema,
  upsertAiAgentSchema,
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
import { AiAgentService, type TenantScope } from './ai-agent.service';
import { AiHandoverService } from './ai-handover.service';
import { KnowledgeService } from './knowledge.service';

/** Same shape inbox.controller.ts uses for multipart uploads. */
interface UploadedMultipartFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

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
 * AI Agent configuration, provider credentials, knowledge and history.
 *
 * Reads need AI_AGENT_VIEW; every write needs AI_AGENT_MANAGE, because
 * connecting a provider spends the workspace's money and activating an agent
 * lets it message customers unattended.
 */
@Controller('ai-agent')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
@RequirePermission(PERMISSIONS.AI_AGENT_VIEW)
export class AiAgentController {
  public constructor(
    private readonly agents: AiAgentService,
    private readonly knowledge: KnowledgeService,
    private readonly handover: AiHandoverService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  public async overview(@CurrentActor() actor: RequestActor) {
    return this.agents.overview(scopeOf(actor));
  }

  @Put()
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  @RateLimit({ points: 60, durationSeconds: 60, keyPrefix: 'ai-agent.save' })
  public async save(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const input = parse(upsertAiAgentSchema, body);
    const agent = await this.agents.save(scopeOf(actor), actor.identity.userId, input);
    await this.audit(actor, req, 'ai_agent.saved', agent.id, { fields: Object.keys(input) });
    return { agent };
  }

  @Post('activate')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  public async activate(@CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const agent = await this.agents.activate(scopeOf(actor));
    await this.audit(actor, req, 'ai_agent.activated', agent.id, {});
    return { agent };
  }

  @Post('pause')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  public async pause(@CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const agent = await this.agents.pause(scopeOf(actor));
    await this.audit(actor, req, 'ai_agent.paused', agent.id, {});
    return { agent };
  }

  // --- provider -----------------------------------------------------------

  @Put('provider')
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'ai-agent.provider' })
  public async saveProvider(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const input = parse(saveAiProviderSchema, body);
    const provider = await this.agents.saveProvider(scopeOf(actor), actor.identity.userId, input);
    // The key itself is never logged, audited or returned — only which
    // provider and model the workspace chose.
    await this.audit(actor, req, 'ai_agent.provider_saved', null, {
      provider: input.provider,
      model: provider.model,
      keyReplaced: Boolean(input.apiKey),
    });
    return { provider };
  }

  @Post('provider/test')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'ai-agent.provider.test' })
  public async testProvider(@CurrentActor() actor: RequestActor) {
    return { provider: await this.agents.testProvider(scopeOf(actor)) };
  }

  @Delete('provider')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  public async disconnectProvider(@CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const provider = await this.agents.disconnectProvider(scopeOf(actor));
    await this.audit(actor, req, 'ai_agent.provider_disconnected', null, {});
    return { provider };
  }

  // --- knowledge ----------------------------------------------------------

  @Get('knowledge')
  public async listKnowledge(@CurrentActor() actor: RequestActor) {
    return { sources: await this.knowledge.list(scopeOf(actor)) };
  }

  @Get('knowledge/:id')
  public async previewKnowledge(@Param('id', new ParseUUIDPipe()) id: string, @CurrentActor() actor: RequestActor) {
    return this.knowledge.preview(scopeOf(actor), id);
  }

  @Post('knowledge/text')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'ai-agent.knowledge.text' })
  public async addText(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const input = parse(createTextKnowledgeSchema, body);
    const source = await this.knowledge.addText(scopeOf(actor), actor.identity.userId, input);
    await this.audit(actor, req, 'ai_agent.knowledge_added', source.id, { type: 'TEXT' });
    return { source };
  }

  @Post('knowledge/faq')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'ai-agent.knowledge.faq' })
  public async addFaq(@Body() body: unknown, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const input = parse(createFaqKnowledgeSchema, body);
    const source = await this.knowledge.addFaq(scopeOf(actor), actor.identity.userId, input);
    await this.audit(actor, req, 'ai_agent.knowledge_added', source.id, { type: 'FAQ' });
    return { source };
  }

  @Post('knowledge/pdf')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'ai-agent.knowledge.pdf' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: KNOWLEDGE_PDF_MAX_BYTES } }))
  public async addPdf(
    @UploadedFile() file: UploadedMultipartFile | undefined,
    @Body('title') title: string | undefined,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    if (!file) throw new BadRequestException('Attach a PDF file.');
    const source = await this.knowledge.addPdf(scopeOf(actor), actor.identity.userId, file, title);
    await this.audit(actor, req, 'ai_agent.knowledge_added', source.id, { type: 'PDF', status: source.status });
    return { source };
  }

  @Delete('knowledge/:id')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.AI_AGENT_MANAGE)
  public async removeKnowledge(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const result = await this.knowledge.remove(scopeOf(actor), id);
    await this.audit(actor, req, 'ai_agent.knowledge_deleted', id, {});
    return result;
  }

  // --- conversation handover ---------------------------------------------
  //
  // These live here rather than on InboxController so InboxModule keeps no
  // dependency on AiModule (which imports it to send replies). Taking over is
  // an everyday queue action, so it needs INBOX_REPLY rather than the
  // administrative AI_AGENT_MANAGE.

  @Get('conversations/:conversationId')
  public async conversationState(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    return { state: await this.handover.get(scopeOf(actor), conversationId) };
  }

  @Post('conversations/:conversationId/take-over')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_REPLY)
  public async takeOver(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const state = await this.handover.takeOver(scopeOf(actor), conversationId, actor.identity.userId);
    await this.audit(actor, req, 'ai_agent.conversation_taken_over', conversationId, {});
    return { state };
  }

  @Post('conversations/:conversationId/resume')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_REPLY)
  public async resumeAi(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const state = await this.handover.resume(scopeOf(actor), conversationId, actor.identity.userId);
    await this.audit(actor, req, 'ai_agent.conversation_resumed', conversationId, {});
    return { state };
  }

  @Post('conversations/:conversationId/pause')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_REPLY)
  public async pauseAi(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const state = await this.handover.pause(scopeOf(actor), conversationId, actor.identity.userId);
    await this.audit(actor, req, 'ai_agent.conversation_paused', conversationId, {});
    return { state };
  }

  // --- history and usage --------------------------------------------------

  @Get('generations')
  public async generations(@Query() query: unknown, @CurrentActor() actor: RequestActor) {
    return this.agents.listGenerations(scopeOf(actor), parse(listAiGenerationsQuerySchema, query ?? {}));
  }

  @Get('usage')
  public async usage(@CurrentActor() actor: RequestActor) {
    return { usage: await this.agents.usage(scopeOf(actor)) };
  }

  private audit(
    actor: RequestActor,
    req: RequestWithActor,
    action: string,
    entityId: string | null,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const tenant = actor.tenant!;
    return this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action,
      entityType: 'ai_agent',
      entityId,
      ipAddress: req.ip ?? null,
      metadata,
    });
  }
}
