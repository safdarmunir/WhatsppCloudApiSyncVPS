import {
  BadRequestException,
  Body,
  ForbiddenException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { z, ZodTypeAny } from 'zod';
import {
  assignContactTagSchema,
  hasPermission,
  bulkConversationActionSchema,
  createContactTagSchema,
  createInternalNoteSchema,
  PERMISSIONS,
  savedReplySchema,
  setConversationPrioritySchema,
  setConversationStatusSchema,
  type RequestActor,
} from '@cloudvision/shared';
import { SessionGuard } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { TeamInboxService, type TenantScope } from './team-inbox.service';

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
 * The team inbox's CRM surface, mounted under the existing /inbox prefix so
 * it inherits the same guards, tenant scoping and conventions as the rest of
 * the inbox rather than becoming a second messaging API.
 *
 * Permissions follow the existing tiers: everyday queue work (notes, tags,
 * status, priority, bulk) is INBOX_CRM at agent level, while defining the
 * workspace's tag vocabulary and saved replies is INBOX_SETTINGS at admin
 * level. Nothing here can send a WhatsApp message.
 */
@Controller('inbox')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
export class TeamInboxController {
  public constructor(private readonly teamInbox: TeamInboxService) {}

  // --- tag definitions ----------------------------------------------------

  @Get('tags')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  public async listTags(@CurrentActor() actor: RequestActor) {
    return { tags: await this.teamInbox.listTags(scopeOf(actor)) };
  }

  @Post('tags')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.INBOX_SETTINGS)
  @RateLimit({ points: 60, durationSeconds: 60, keyPrefix: 'inbox.tags.create' })
  public async createTag(@Body() body: unknown, @CurrentActor() actor: RequestActor) {
    const input = parse(createContactTagSchema, body);
    return { tag: await this.teamInbox.createTag(scopeOf(actor), actor.identity.userId, input) };
  }

  @Delete('tags/:tagId')
  @RequirePermission(PERMISSIONS.INBOX_SETTINGS)
  public async deleteTag(@Param('tagId', new ParseUUIDPipe()) tagId: string, @CurrentActor() actor: RequestActor) {
    return this.teamInbox.deleteTag(scopeOf(actor), tagId);
  }

  // --- tags on a conversation --------------------------------------------

  @Post('conversations/:conversationId/tags')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_CRM)
  public async addTag(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    const input = parse(assignContactTagSchema, body);
    return {
      tags: await this.teamInbox.addTagToConversation(
        scopeOf(actor),
        actor.identity.userId,
        conversationId,
        input.tagId,
      ),
    };
  }

  @Delete('conversations/:conversationId/tags/:tagId')
  @RequirePermission(PERMISSIONS.INBOX_CRM)
  public async removeTag(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Param('tagId', new ParseUUIDPipe()) tagId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    return {
      tags: await this.teamInbox.removeTagFromConversation(
        scopeOf(actor),
        actor.identity.userId,
        conversationId,
        tagId,
      ),
    };
  }

  // --- internal notes -----------------------------------------------------

  @Get('conversations/:conversationId/notes')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  public async listNotes(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    return { notes: await this.teamInbox.listNotes(scopeOf(actor), conversationId) };
  }

  @Post('conversations/:conversationId/notes')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.INBOX_CRM)
  @RateLimit({ points: 120, durationSeconds: 60, keyPrefix: 'inbox.notes.create' })
  public async createNote(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    const input = parse(createInternalNoteSchema, body);
    return {
      note: await this.teamInbox.createNote(scopeOf(actor), actor.identity.userId, conversationId, input),
    };
  }

  @Delete('notes/:noteId')
  @RequirePermission(PERMISSIONS.INBOX_CRM)
  public async deleteNote(@Param('noteId', new ParseUUIDPipe()) noteId: string, @CurrentActor() actor: RequestActor) {
    return this.teamInbox.deleteNote(scopeOf(actor), actor.identity.userId, noteId);
  }

  // --- saved replies ------------------------------------------------------

  @Get('saved-replies')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  public async listSavedReplies(@CurrentActor() actor: RequestActor) {
    return { savedReplies: await this.teamInbox.listSavedReplies(scopeOf(actor)) };
  }

  @Post('saved-replies')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.INBOX_SETTINGS)
  public async createSavedReply(@Body() body: unknown, @CurrentActor() actor: RequestActor) {
    const input = parse(savedReplySchema, body);
    return { savedReply: await this.teamInbox.createSavedReply(scopeOf(actor), actor.identity.userId, input) };
  }

  @Put('saved-replies/:replyId')
  @RequirePermission(PERMISSIONS.INBOX_SETTINGS)
  public async updateSavedReply(
    @Param('replyId', new ParseUUIDPipe()) replyId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    const input = parse(savedReplySchema, body);
    return { savedReply: await this.teamInbox.updateSavedReply(scopeOf(actor), replyId, input) };
  }

  @Delete('saved-replies/:replyId')
  @RequirePermission(PERMISSIONS.INBOX_SETTINGS)
  public async deleteSavedReply(
    @Param('replyId', new ParseUUIDPipe()) replyId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    return this.teamInbox.deleteSavedReply(scopeOf(actor), replyId);
  }

  // --- workflow state -----------------------------------------------------

  @Post('conversations/:conversationId/status')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_CRM)
  public async setStatus(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    const input = parse(setConversationStatusSchema, body);
    return this.teamInbox.setStatus(scopeOf(actor), actor.identity.userId, conversationId, input.status);
  }

  @Post('conversations/:conversationId/priority')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_CRM)
  public async setPriority(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
  ) {
    const input = parse(setConversationPrioritySchema, body);
    return this.teamInbox.setPriority(scopeOf(actor), actor.identity.userId, conversationId, input.priority);
  }

  // --- activity -----------------------------------------------------------

  @Get('conversations/:conversationId/activity')
  @RequirePermission(PERMISSIONS.INBOX_VIEW)
  public async activity(
    @Param('conversationId', new ParseUUIDPipe()) conversationId: string,
    @CurrentActor() actor: RequestActor,
  ) {
    return { activity: await this.teamInbox.activity(scopeOf(actor), conversationId) };
  }

  // --- bulk ---------------------------------------------------------------

  @Post('bulk')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.INBOX_CRM)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'inbox.bulk' })
  public async bulk(@Body() body: unknown, @CurrentActor() actor: RequestActor) {
    const input = parse(bulkConversationActionSchema, body);
    // Bulk is a convenience over the single-conversation actions, never a
    // way around their permissions: assigning and archiving still require
    // the same tiers they do one at a time.
    const role = actor.tenant!.role;
    if (
      (input.action === 'assign' || input.action === 'unassign') &&
      !hasPermission(role, PERMISSIONS.INBOX_ASSIGN)
    ) {
      throw new ForbiddenException('You do not have permission to assign conversations.');
    }
    if (input.action === 'archive' && !hasPermission(role, PERMISSIONS.INBOX_ARCHIVE)) {
      throw new ForbiddenException('You do not have permission to archive conversations.');
    }
    return this.teamInbox.bulk(scopeOf(actor), actor.identity.userId, input);
  }
}
