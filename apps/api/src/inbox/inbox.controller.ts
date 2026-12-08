import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  assignConversationSchema,
  listConversationsQuerySchema,
  listMessagesQuerySchema,
  messageStatusesQuerySchema,
  PERMISSIONS,
  sendAudioSchema,
  sendImageSchema,
  sendReplySchema,
  startConversationSchema,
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
import { InboxService, MAX_OUTGOING_AUDIO_BYTES, MAX_OUTGOING_IMAGE_BYTES } from './inbox.service';

/**
 * Minimal shape we need from a Multer in-memory file — kept local instead
 * of depending on `@types/multer` (not installed) purely for these two
 * fields.
 */
interface UploadedMulterFile {
  buffer: Buffer;
  mimetype: string;
}

@Controller('inbox')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
export class InboxController {
  public constructor(
    private readonly inboxService: InboxService,
    private readonly auditService: AuditService,
  ) {}

  @Get('conversations')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  public async listConversations(@Query() query: unknown, @CurrentActor() actor: RequestActor) {
    const parsed = listConversationsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    // Returns the page plus totals and tab counts; `conversations` stays at
    // the top level so pre-team-inbox clients keep reading the same field.
    return this.inboxService.listConversations(
      tenant.organizationId,
      tenant.companyId,
      parsed.data,
      actor.identity.userId,
    );
  }

  /**
   * "New message" free-form flow — finds-or-creates the contact and
   * conversation for the destination number, then sends. Only succeeds if
   * that contact's 24h customer-service window is already open; a
   * brand-new contact must instead be reached via POST /templates/send.
   */
  @Post('messages')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_REPLY)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'inbox.start' })
  public async startConversation(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = startConversationSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const result = await this.inboxService.startConversation({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      createdByUserId: actor.identity.userId,
      source: 'HUMAN_INBOX',
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'messages.conversation_started',
      entityType: 'message',
      entityId: result.message.id,
      ipAddress: req.ip,
      metadata: { conversationId: result.conversation.id },
    });

    return result;
  }

  @Get('conversations/:conversationId/messages')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  public async listMessages(
    @Param('conversationId') conversationId: string,
    @Query() query: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    const parsed = listMessagesQuerySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    return this.inboxService.listMessages(
      tenant.organizationId,
      tenant.companyId,
      conversationId,
      parsed.data,
    );
  }

  /**
   * Current status of a few messages in this conversation, for the open
   * thread's ✓ / ✓✓ / read ticks. Polled every few seconds, so it returns
   * only id, status, updatedAt and clientRequestId — no message content.
   */
  @Get('conversations/:conversationId/message-statuses')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  @RateLimit({ points: 120, durationSeconds: 60, keyPrefix: 'inbox.message-statuses' })
  public async getMessageStatuses(
    @Param('conversationId') conversationId: string,
    @Query() query: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    const parsed = messageStatusesQuerySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    const statuses = await this.inboxService.getMessageStatuses(
      tenant.organizationId,
      tenant.companyId,
      conversationId,
      parsed.data.ids,
    );
    return { statuses };
  }

  /**
   * Streams an inbound IMAGE message's bytes on demand — fetched fresh from
   * Meta via the stored mediaId on every request, never cached/persisted
   * server-side beyond this response. Tenant-scoped and permission-gated
   * exactly like every other inbox read.
   */
  @Get('messages/:messageId/media')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  @Header('Cache-Control', 'private, max-age=3600')
  public async getMessageMedia(
    @Param('messageId') messageId: string,
    @CurrentActor() actor: RequestActor,
  ): Promise<StreamableFile> {
    const tenant = actor.tenant!;
    const media = await this.inboxService.getMessageMedia(tenant.organizationId, tenant.companyId, messageId);
    return new StreamableFile(media.data, { type: media.mimeType ?? 'application/octet-stream' });
  }

  @Post('conversations/:conversationId/reply')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_REPLY)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'inbox.reply' })
  public async reply(
    @Param('conversationId') conversationId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = sendReplySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const message = await this.inboxService.sendReply({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      conversationId,
      createdByUserId: actor.identity.userId,
      source: 'HUMAN_INBOX',
      input: parsed.data,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'messages.reply_sent',
      entityType: 'message',
      entityId: message.id,
      ipAddress: req.ip,
      // Never the reply body — conversation identifier only.
      metadata: { conversationId },
    });

    return { message };
  }

  /**
   * Outgoing image reply — multipart/form-data (`file` + optional
   * `caption`). The interceptor's fileSize limit is a hard memory-safety
   * backstop only (2x the real 5MB limit); the actual, user-facing
   * mimetype/size validation happens in InboxService.sendImageReply so
   * rejections get a clean message instead of a raw Multer error.
   */
  @Post('conversations/:conversationId/image')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_REPLY)
  @RateLimit({ points: 15, durationSeconds: 60, keyPrefix: 'inbox.image' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_OUTGOING_IMAGE_BYTES * 2 } }))
  public async sendImage(
    @Param('conversationId') conversationId: string,
    @UploadedFile() file: UploadedMulterFile | undefined,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    if (!file) {
      throw new BadRequestException('An image file is required.');
    }
    const parsed = sendImageSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const message = await this.inboxService.sendImageReply({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      conversationId,
      createdByUserId: actor.identity.userId,
      file: { buffer: file.buffer, mimeType: file.mimetype },
      caption: parsed.data.caption ?? null,
      clientRequestId: parsed.data.clientRequestId,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'messages.image_sent',
      entityType: 'message',
      entityId: message.id,
      ipAddress: req.ip,
      metadata: { conversationId },
    });

    return { message };
  }

  /**
   * Outgoing audio/voice-note reply — multipart/form-data (`file` only, no
   * caption field: Meta's audio message object has no caption). Same
   * pattern as sendImage — the interceptor's fileSize limit is a hard
   * memory-safety backstop only; real MIME/size validation happens in
   * InboxService.sendAudioReply.
   */
  @Post('conversations/:conversationId/audio')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_REPLY)
  @RateLimit({ points: 15, durationSeconds: 60, keyPrefix: 'inbox.audio' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_OUTGOING_AUDIO_BYTES * 2 } }))
  public async sendAudio(
    @Param('conversationId') conversationId: string,
    @UploadedFile() file: UploadedMulterFile | undefined,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    if (!file) {
      throw new BadRequestException('An audio file is required.');
    }
    const parsed = sendAudioSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const message = await this.inboxService.sendAudioReply({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      conversationId,
      createdByUserId: actor.identity.userId,
      file: { buffer: file.buffer, mimeType: file.mimetype },
      clientRequestId: parsed.data.clientRequestId,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'messages.audio_sent',
      entityType: 'message',
      entityId: message.id,
      ipAddress: req.ip,
      metadata: { conversationId },
    });

    return { message };
  }

  /** Archiving is the default, safe, reversible action — hides the conversation from the active Inbox without deleting anything. */
  @Post('conversations/:conversationId/archive')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_ARCHIVE)
  @RateLimit({ points: 60, durationSeconds: 60, keyPrefix: 'inbox.archive' })
  public async archive(
    @Param('conversationId') conversationId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const conversation = await this.inboxService.archiveConversation(
      tenant.organizationId,
      tenant.companyId,
      conversationId,
      actor.identity.userId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'conversations.archived',
      entityType: 'conversation',
      entityId: conversation.id,
      ipAddress: req.ip,
    });

    return { conversation };
  }

  @Post('conversations/:conversationId/restore')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_ARCHIVE)
  @RateLimit({ points: 60, durationSeconds: 60, keyPrefix: 'inbox.restore' })
  public async restore(
    @Param('conversationId') conversationId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const conversation = await this.inboxService.restoreConversation(
      tenant.organizationId,
      tenant.companyId,
      conversationId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'conversations.restored',
      entityType: 'conversation',
      entityId: conversation.id,
      ipAddress: req.ip,
    });

    return { conversation };
  }

  /**
   * Assigns or reassigns a conversation to a teammate — the same handler
   * covers both, since reassignment is just calling this again with a
   * different assigneeUserId. Unassigning is the separate no-body route
   * below, mirroring the archive/restore pairing above.
   */
  @Post('conversations/:conversationId/assign')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_ASSIGN)
  @RateLimit({ points: 60, durationSeconds: 60, keyPrefix: 'inbox.assign' })
  public async assign(
    @Param('conversationId') conversationId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = assignConversationSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    const { conversation, previousAssigneeUserId } = await this.inboxService.assignConversation(
      tenant.organizationId,
      tenant.companyId,
      conversationId,
      parsed.data.assigneeUserId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'conversations.assigned',
      entityType: 'conversation',
      entityId: conversation.id,
      ipAddress: req.ip,
      metadata: { previousAssigneeUserId, newAssigneeUserId: parsed.data.assigneeUserId },
    });

    return { conversation };
  }

  @Post('conversations/:conversationId/unassign')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_ASSIGN)
  @RateLimit({ points: 60, durationSeconds: 60, keyPrefix: 'inbox.unassign' })
  public async unassign(
    @Param('conversationId') conversationId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;
    const { conversation, previousAssigneeUserId } = await this.inboxService.unassignConversation(
      tenant.organizationId,
      tenant.companyId,
      conversationId,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'conversations.unassigned',
      entityType: 'conversation',
      entityId: conversation.id,
      ipAddress: req.ip,
      metadata: { previousAssigneeUserId },
    });

    return { conversation };
  }

  /**
   * Irreversible — restricted to Company Admins and above (see
   * PERMISSIONS.INBOX_DELETE). The frontend is expected to confirm this
   * explicitly before calling it; the backend enforces the permission
   * boundary regardless of what the client does.
   */
  @Delete('conversations/:conversationId')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_DELETE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'inbox.delete' })
  public async deletePermanently(
    @Param('conversationId') conversationId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const tenant = actor.tenant!;

    await this.inboxService.deleteConversationPermanently(tenant.organizationId, tenant.companyId, conversationId);

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'conversations.deleted_permanently',
      entityType: 'conversation',
      entityId: conversationId,
      ipAddress: req.ip,
    });

    return { deleted: true };
  }
}
