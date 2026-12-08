import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import {
  BULK_MAX_CONVERSATIONS,
  CONVERSATION_ACTIVITY_ACTIONS,
  CONVERSATION_PRIORITY_LABELS,
  CONVERSATION_STATUS_LABELS,
  type BulkConversationActionInput,
  type ContactTagView,
  type ConversationActivityView,
  type ConversationPriority,
  type ConversationWorkflowStatus,
  type CreateContactTagInput,
  type CreateInternalNoteInput,
  type InternalNoteView,
  type SavedReplyInput,
  type SavedReplyView,
  type TagColor,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

export interface TenantScope {
  organizationId: string;
  companyId: string;
}

/**
 * The team inbox's CRM layer: tags, internal notes, saved replies, workflow
 * status, priority and bulk queue actions.
 *
 * Three rules hold for everything in this file:
 *
 *  - **Nothing here talks to WhatsApp.** No method touches InboxService's
 *    send path, the outbound quota or the Meta client, so no CRM action can
 *    message a customer or cost a message.
 *  - **Nothing here changes who is answering.** AI handover state is owned by
 *    AiHandoverService; tagging, noting, assigning or resolving a thread
 *    leaves it exactly as it was.
 *  - **Nothing here trusts an id from the browser.** Every id is re-read
 *    inside the caller's own (organizationId, companyId) before it is used.
 */
@Injectable()
export class TeamInboxService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // --- tags ---------------------------------------------------------------

  public async listTags(scope: TenantScope): Promise<ContactTagView[]> {
    const rows = await this.prisma.contactTag.findMany({
      where: scope,
      orderBy: { name: 'asc' },
      include: { _count: { select: { assignments: true } } },
    });
    return rows.map((row) => this.toTagView(row, row._count.assignments));
  }

  public async createTag(scope: TenantScope, userId: string, input: CreateContactTagInput): Promise<ContactTagView> {
    const name = String(input.name).trim();
    try {
      const tag = await this.prisma.contactTag.create({
        data: {
          ...scope,
          name,
          description: input.description?.trim() || null,
          color: (input.color ?? 'neutral') as TagColor,
          createdByUserId: userId,
        },
      });
      return this.toTagView(tag, 0);
    } catch (error) {
      // The unique index is what actually enforces one name per workspace.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(`A tag named “${name}” already exists in this workspace.`);
      }
      throw error;
    }
  }

  public async deleteTag(scope: TenantScope, tagId: string): Promise<{ deleted: true }> {
    const tag = await this.prisma.contactTag.findFirst({ where: { ...scope, id: tagId } });
    if (!tag) throw new NotFoundException('Tag not found.');
    // Assignments cascade; the contacts themselves are untouched.
    await this.prisma.contactTag.delete({ where: { id: tag.id } });
    return { deleted: true };
  }

  /** Tags a conversation's contact. Idempotent: tagging twice is not an error. */
  public async addTagToConversation(
    scope: TenantScope,
    userId: string,
    conversationId: string,
    tagId: string,
  ): Promise<ContactTagView[]> {
    const conversation = await this.requireConversation(scope, conversationId);
    const tag = await this.prisma.contactTag.findFirst({ where: { ...scope, id: tagId } });
    if (!tag) throw new NotFoundException('Tag not found.');

    const existing = await this.prisma.contactTagAssignment.findFirst({
      where: { contactId: conversation.contactId, tagId: tag.id },
    });
    if (!existing) {
      await this.prisma.contactTagAssignment.create({
        data: { ...scope, contactId: conversation.contactId, tagId: tag.id, createdByUserId: userId },
      });
      await this.record(scope, userId, 'conversations.tag_added', conversationId, { tag: tag.name });
    }
    return this.contactTags(scope, conversation.contactId);
  }

  public async removeTagFromConversation(
    scope: TenantScope,
    userId: string,
    conversationId: string,
    tagId: string,
  ): Promise<ContactTagView[]> {
    const conversation = await this.requireConversation(scope, conversationId);
    const tag = await this.prisma.contactTag.findFirst({ where: { ...scope, id: tagId } });
    if (!tag) throw new NotFoundException('Tag not found.');

    const removed = await this.prisma.contactTagAssignment.deleteMany({
      where: { contactId: conversation.contactId, tagId: tag.id },
    });
    if (removed.count > 0) {
      await this.record(scope, userId, 'conversations.tag_removed', conversationId, { tag: tag.name });
    }
    return this.contactTags(scope, conversation.contactId);
  }

  private async contactTags(scope: TenantScope, contactId: string): Promise<ContactTagView[]> {
    const rows = await this.prisma.contactTagAssignment.findMany({
      where: { ...scope, contactId },
      include: { tag: true },
      orderBy: { tag: { name: 'asc' } },
    });
    return rows.map((row) => this.toTagView(row.tag));
  }

  // --- internal notes -----------------------------------------------------

  public async listNotes(scope: TenantScope, conversationId: string): Promise<InternalNoteView[]> {
    await this.requireConversation(scope, conversationId);
    const rows = await this.prisma.internalNote.findMany({
      where: { ...scope, conversationId, deletedAt: null },
      include: { author: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((row) => this.toNoteView(row));
  }

  /**
   * Writes a note about a conversation.
   *
   * The note is stored in its own table and never in `Message`. That is the
   * whole safety property: because it is not a message, it cannot be picked
   * up by the send path, the AI trigger, the automation trigger or the
   * outbound quota, and the customer can never see it.
   */
  public async createNote(
    scope: TenantScope,
    userId: string,
    conversationId: string,
    input: CreateInternalNoteInput,
  ): Promise<InternalNoteView> {
    const conversation = await this.requireConversation(scope, conversationId);
    const note = await this.prisma.internalNote.create({
      data: {
        ...scope,
        conversationId: conversation.id,
        contactId: conversation.contactId,
        authorUserId: userId,
        body: String(input.body).trim(),
      },
      include: { author: true },
    });
    await this.record(scope, userId, 'conversations.note_created', conversationId, {});
    return this.toNoteView(note);
  }

  public async deleteNote(scope: TenantScope, userId: string, noteId: string): Promise<{ deleted: true }> {
    const note = await this.prisma.internalNote.findFirst({ where: { ...scope, id: noteId, deletedAt: null } });
    if (!note) throw new NotFoundException('Note not found.');
    await this.prisma.internalNote.update({ where: { id: note.id }, data: { deletedAt: new Date() } });
    await this.record(scope, userId, 'conversations.note_deleted', note.conversationId, {});
    return { deleted: true };
  }

  // --- saved replies ------------------------------------------------------

  public async listSavedReplies(scope: TenantScope): Promise<SavedReplyView[]> {
    const rows = await this.prisma.savedReply.findMany({ where: scope, orderBy: { title: 'asc' } });
    return rows.map((row) => this.toSavedReplyView(row));
  }

  public async createSavedReply(scope: TenantScope, userId: string, input: SavedReplyInput): Promise<SavedReplyView> {
    try {
      const reply = await this.prisma.savedReply.create({
        data: {
          ...scope,
          title: String(input.title).trim(),
          body: String(input.body).trim(),
          shortcut: input.shortcut ? String(input.shortcut) : null,
          createdByUserId: userId,
        },
      });
      return this.toSavedReplyView(reply);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A saved reply with that title or shortcut already exists.');
      }
      throw error;
    }
  }

  public async updateSavedReply(
    scope: TenantScope,
    replyId: string,
    input: SavedReplyInput,
  ): Promise<SavedReplyView> {
    const existing = await this.prisma.savedReply.findFirst({ where: { ...scope, id: replyId } });
    if (!existing) throw new NotFoundException('Saved reply not found.');
    try {
      const reply = await this.prisma.savedReply.update({
        where: { id: existing.id },
        data: {
          title: String(input.title).trim(),
          body: String(input.body).trim(),
          shortcut: input.shortcut ? String(input.shortcut) : null,
        },
      });
      return this.toSavedReplyView(reply);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A saved reply with that title or shortcut already exists.');
      }
      throw error;
    }
  }

  public async deleteSavedReply(scope: TenantScope, replyId: string): Promise<{ deleted: true }> {
    const existing = await this.prisma.savedReply.findFirst({ where: { ...scope, id: replyId } });
    if (!existing) throw new NotFoundException('Saved reply not found.');
    await this.prisma.savedReply.delete({ where: { id: existing.id } });
    return { deleted: true };
  }

  // --- workflow state -----------------------------------------------------

  public async setStatus(
    scope: TenantScope,
    userId: string,
    conversationId: string,
    status: ConversationWorkflowStatus,
  ): Promise<{ status: ConversationWorkflowStatus }> {
    const conversation = await this.requireConversation(scope, conversationId);
    if (conversation.status !== status) {
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { status, statusChangedAt: new Date() },
      });
      await this.record(scope, userId, 'conversations.status_changed', conversationId, {
        from: conversation.status,
        to: status,
      });
    }
    return { status };
  }

  public async setPriority(
    scope: TenantScope,
    userId: string,
    conversationId: string,
    priority: ConversationPriority,
  ): Promise<{ priority: ConversationPriority }> {
    const conversation = await this.requireConversation(scope, conversationId);
    if (conversation.priority !== priority) {
      await this.prisma.conversation.update({ where: { id: conversation.id }, data: { priority } });
      await this.record(scope, userId, 'conversations.priority_changed', conversationId, {
        from: conversation.priority,
        to: priority,
      });
    }
    return { priority };
  }

  // --- bulk ---------------------------------------------------------------

  /**
   * Applies one queue action to several conversations.
   *
   * Deliberately limited to queue management: there is no bulk send and no
   * bulk AI, so a mis-click can annoy the team but can never message a
   * customer. Ids are filtered to the caller's own workspace first, so a
   * foreign id is silently skipped rather than acted on.
   */
  public async bulk(
    scope: TenantScope,
    userId: string,
    input: BulkConversationActionInput,
  ): Promise<{ updated: number; skipped: number }> {
    const ids = [...new Set(input.conversationIds)];
    if (ids.length === 0) throw new BadRequestException('Select at least one conversation.');
    if (ids.length > BULK_MAX_CONVERSATIONS) {
      throw new BadRequestException(`At most ${BULK_MAX_CONVERSATIONS} conversations can be updated at once.`);
    }

    const owned = await this.prisma.conversation.findMany({
      where: { ...scope, id: { in: ids } },
      select: { id: true, contactId: true, status: true, priority: true, assignedToUserId: true },
    });
    const skipped = ids.length - owned.length;
    if (owned.length === 0) return { updated: 0, skipped };
    const ownedIds = owned.map((row) => row.id);

    switch (input.action) {
      case 'assign': {
        if (!input.assignedToUserId) throw new BadRequestException('Choose a teammate to assign to.');
        await this.requireMember(scope, input.assignedToUserId);
        await this.prisma.conversation.updateMany({
          where: { ...scope, id: { in: ownedIds } },
          data: { assignedToUserId: input.assignedToUserId },
        });
        await this.recordMany(scope, userId, 'conversations.assigned', ownedIds, {
          assigneeUserId: input.assignedToUserId,
        });
        break;
      }
      case 'unassign': {
        await this.prisma.conversation.updateMany({
          where: { ...scope, id: { in: ownedIds } },
          data: { assignedToUserId: null },
        });
        await this.recordMany(scope, userId, 'conversations.unassigned', ownedIds, {});
        break;
      }
      case 'status': {
        if (!input.status) throw new BadRequestException('Choose a status.');
        await this.prisma.conversation.updateMany({
          where: { ...scope, id: { in: ownedIds } },
          data: { status: input.status, statusChangedAt: new Date() },
        });
        await this.recordMany(scope, userId, 'conversations.status_changed', ownedIds, { to: input.status });
        break;
      }
      case 'priority': {
        if (!input.priority) throw new BadRequestException('Choose a priority.');
        await this.prisma.conversation.updateMany({
          where: { ...scope, id: { in: ownedIds } },
          data: { priority: input.priority },
        });
        await this.recordMany(scope, userId, 'conversations.priority_changed', ownedIds, {
          to: input.priority,
        });
        break;
      }
      case 'tag': {
        if (!input.tagId) throw new BadRequestException('Choose a tag.');
        const tag = await this.prisma.contactTag.findFirst({ where: { ...scope, id: input.tagId } });
        if (!tag) throw new NotFoundException('Tag not found.');
        // createMany + skipDuplicates keeps re-tagging idempotent.
        await this.prisma.contactTagAssignment.createMany({
          data: owned.map((row) => ({
            ...scope,
            contactId: row.contactId,
            tagId: tag.id,
            createdByUserId: userId,
          })),
          skipDuplicates: true,
        });
        await this.recordMany(scope, userId, 'conversations.tag_added', ownedIds, { tag: tag.name });
        break;
      }
      case 'archive': {
        await this.prisma.conversation.updateMany({
          where: { ...scope, id: { in: ownedIds } },
          data: { archivedAt: new Date(), archivedByUserId: userId },
        });
        await this.recordMany(scope, userId, 'conversations.archived', ownedIds, {});
        break;
      }
    }

    return { updated: owned.length, skipped };
  }

  // --- activity -----------------------------------------------------------

  /**
   * The conversation's decision history, read from the existing audit trail.
   *
   * Only the actions a person would want to see are listed — assignment,
   * status, priority, tags, notes and AI handover. Delivery receipts, read
   * receipts, webhook traffic and queue events are deliberately excluded so
   * the timeline stays readable.
   */
  public async activity(scope: TenantScope, conversationId: string): Promise<ConversationActivityView[]> {
    await this.requireConversation(scope, conversationId);
    const rows = await this.prisma.auditEvent.findMany({
      where: {
        ...scope,
        entityId: conversationId,
        action: { in: [...CONVERSATION_ACTIVITY_ACTIONS] },
      },
      include: { actor: true },
      orderBy: { occurredAt: 'desc' },
      take: 50,
    });
    return rows.map((row) => ({
      id: row.id,
      action: row.action,
      summary: activitySummary(row.action, row.metadata as Record<string, unknown> | null),
      actor: row.actor
        ? { userId: row.actor.id, displayName: row.actor.displayName, email: row.actor.email }
        : null,
      occurredAt: row.occurredAt.toISOString(),
    }));
  }

  // --- helpers ------------------------------------------------------------

  private async requireConversation(scope: TenantScope, conversationId: string) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { ...scope, id: conversationId },
    });
    if (!conversation) throw new NotFoundException('Conversation not found.');
    return conversation;
  }

  /** An assignee must be an active member of this very workspace. */
  private async requireMember(scope: TenantScope, userId: string) {
    const membership = await this.prisma.companyMembership.findFirst({
      where: { ...scope, userId, status: 'ACTIVE' },
    });
    if (!membership) throw new BadRequestException('That teammate is not an active member of this workspace.');
    return membership;
  }

  private record(
    scope: TenantScope,
    userId: string,
    action: string,
    conversationId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record({
      ...scope,
      actorUserId: userId,
      action,
      entityType: 'conversation',
      entityId: conversationId,
      metadata,
    });
  }

  private async recordMany(
    scope: TenantScope,
    userId: string,
    action: string,
    conversationIds: string[],
    metadata: Record<string, unknown>,
  ): Promise<void> {
    for (const conversationId of conversationIds) {
      await this.record(scope, userId, action, conversationId, { ...metadata, bulk: true });
    }
  }

  private toTagView(
    row: { id: string; name: string; description: string | null; color: string; createdAt: Date },
    contactCount?: number,
  ): ContactTagView {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      color: row.color as TagColor,
      ...(contactCount === undefined ? {} : { contactCount }),
      createdAt: row.createdAt.toISOString(),
    };
  }

  private toNoteView(row: {
    id: string;
    conversationId: string;
    body: string;
    createdAt: Date;
    updatedAt: Date;
    author: { id: string; displayName: string | null; email: string } | null;
  }): InternalNoteView {
    return {
      id: row.id,
      conversationId: row.conversationId,
      body: row.body,
      author: row.author
        ? { userId: row.author.id, displayName: row.author.displayName, email: row.author.email }
        : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toSavedReplyView(row: {
    id: string;
    title: string;
    body: string;
    shortcut: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): SavedReplyView {
    return {
      id: row.id,
      title: row.title,
      body: row.body,
      shortcut: row.shortcut,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

/** One readable sentence per audit action, built server-side. */
function activitySummary(action: string, metadata: Record<string, unknown> | null): string {
  const value = (key: string): string => String(metadata?.[key] ?? '');
  switch (action) {
    case 'conversations.assigned':
      return 'Assigned the conversation';
    case 'conversations.unassigned':
      return 'Unassigned the conversation';
    case 'conversations.status_changed': {
      const to = value('to') as ConversationWorkflowStatus;
      return `Changed status to ${CONVERSATION_STATUS_LABELS[to] ?? to}`;
    }
    case 'conversations.priority_changed': {
      const to = value('to') as ConversationPriority;
      return `Set priority to ${CONVERSATION_PRIORITY_LABELS[to] ?? to}`;
    }
    case 'conversations.tag_added':
      return `Added the tag “${value('tag')}”`;
    case 'conversations.tag_removed':
      return `Removed the tag “${value('tag')}”`;
    case 'conversations.note_created':
      return 'Added an internal note';
    case 'conversations.note_deleted':
      return 'Deleted an internal note';
    case 'conversations.archived':
      return 'Archived the conversation';
    case 'conversations.restored':
      return 'Restored the conversation';
    case 'ai_agent.conversation_taken_over':
      return 'Took over from the AI agent';
    case 'ai_agent.conversation_resumed':
      return 'Handed the conversation back to the AI agent';
    case 'ai_agent.conversation_paused':
      return 'Paused the AI agent for this conversation';
    default:
      return action;
  }
}
