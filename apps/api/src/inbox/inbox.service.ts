import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Inject } from '@nestjs/common';
import { Prisma, type Contact, type Conversation, type Message, type MessageSource, type User } from '@cloudvision/database';
import {
  CONVERSATION_PAGE_SIZE,
  MESSAGE_PAGE_SIZE,
  isCustomerServiceWindowOpen,
  type ConversationListResult,
  type ConversationSummary,
  type ListConversationsQuery,
  type ListMessagesQuery,
  type MessageStatusUpdate,
  type MessageSummary,
  type SendReplyInput,
  type StartConversationInput,
} from '@cloudvision/shared';
import { CONVERSATION_ORDER, conversationWhere, previewText } from './conversation-list';
import { OutboundWebhookEventsService } from '../outbound-webhooks/outbound-webhook-events.service';
import { PrismaService } from '../prisma/prisma.service';
import { ContactQuotaService } from '../entitlements/contact-quota.service';
import { OutboundMessageQuotaService } from '../entitlements/outbound-message-quota.service';
import { WhatsAppConnectionService } from '../whatsapp/whatsapp-connection.service';
import { META_GRAPH_CLIENT, MetaApiError, type MediaFile, type MetaGraphClient } from '../whatsapp/meta-graph-client';
import { metaSendFailure } from '../whatsapp/meta-send-failure';

/** The scalar conversation fields an outbound message refreshes. */
interface HumanResponseUpdate {
  lastOutboundAt: Date;
  lastHumanOutboundAt?: Date;
  lastHumanResponseMs?: number;
  firstHumanResponseMs?: number;
}

/** WhatsApp Cloud API only accepts these mime types for an outgoing image message. */
export const ALLOWED_OUTGOING_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png']);
/** Meta's documented outgoing image size limit. */
export const MAX_OUTGOING_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * WhatsApp Cloud API's documented supported audio types (Meta's "Supported
 * Media Types" reference). `audio/ogg` is accepted only with the Opus codec
 * — plain OGG/Vorbis is rejected by Meta, but browsers report File.type as
 * a bare "audio/ogg" with no codec parameter, so that's the value checked
 * here; a non-Opus .ogg file sent through this path would be rejected by
 * Meta itself at send time, surfaced as a normal FAILED message. Browser
 * microphone recordings (MediaRecorder) typically produce audio/webm,
 * which is deliberately NOT in this list — see the Step 5 build report:
 * only already-Meta-compatible audio files are accepted, no transcoding.
 */
export const ALLOWED_OUTGOING_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  'audio/aac',
  'audio/amr',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
]);
/** Meta's documented outgoing audio size limit. */
export const MAX_OUTGOING_AUDIO_BYTES = 16 * 1024 * 1024;

/** Message types whose bytes can be downloaded through getMessageMedia — image and audio only (video/document are out of scope through Step 5). */
const RETRIEVABLE_MEDIA_MESSAGE_TYPES: ReadonlySet<string> = new Set(['IMAGE', 'AUDIO']);

export interface SendReplyParams {
  organizationId: string;
  companyId: string;
  conversationId: string;
  /** Null when sent without a user session — the public API, or an automation. */
  createdByUserId: string | null;
  /**
   * Which execution path is sending — recorded on the message as its
   * durable origin. Required so no caller can forget it.
   */
  source: MessageSource;
  input: SendReplyInput;
}

export interface SendImageReplyParams {
  organizationId: string;
  companyId: string;
  conversationId: string;
  createdByUserId: string;
  file: { buffer: Buffer; mimeType: string };
  caption?: string | null;
  clientRequestId?: string;
}

export interface SendAudioReplyParams {
  organizationId: string;
  companyId: string;
  conversationId: string;
  createdByUserId: string;
  file: { buffer: Buffer; mimeType: string };
  clientRequestId?: string;
}

export interface StartConversationParams {
  organizationId: string;
  companyId: string;
  /** Null when sent through the public API (no user session). */
  createdByUserId: string | null;
  /** Durable origin recorded on the message (see SendReplyParams.source). */
  source: MessageSource;
  input: StartConversationInput;
}

type ConversationWithContact = Conversation & { contact: Contact; assignedTo: User | null };

@Injectable()
export class InboxService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly connectionService: WhatsAppConnectionService,
    @Inject(META_GRAPH_CLIENT) private readonly metaClient: MetaGraphClient,
    private readonly outboundEvents: OutboundWebhookEventsService,
    private readonly contactQuota: ContactQuotaService,
    private readonly outboundQuota: OutboundMessageQuotaService,
  ) {}

  /**
   * The team inbox's conversation list: filtered, ordered and paginated in
   * the database.
   *
   * Everything the compact list row needs — contact, assignee, CRM tags, AI
   * state and a preview of the latest message — is gathered in a fixed
   * number of queries regardless of page size, so the row count never turns
   * into a query count.
   */
  public async listConversations(
    organizationId: string,
    companyId: string,
    query: ListConversationsQuery,
    currentUserId?: string,
  ): Promise<ConversationListResult<ConversationSummary>> {
    const where = conversationWhere(query, { organizationId, companyId, currentUserId });
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? CONVERSATION_PAGE_SIZE;

    const [rows, total, counts] = await Promise.all([
      this.prisma.conversation.findMany({
        where,
        include: {
          contact: { include: { tagAssignments: { include: { tag: true } } } },
          assignedTo: true,
          aiState: { select: { handoverState: true } },
        },
        orderBy: CONVERSATION_ORDER,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.conversation.count({ where }),
      this.viewCounts(organizationId, companyId, query, currentUserId),
    ]);

    // One query for the previews of exactly the rows on this page.
    const previews = await this.latestMessagePreviews(
      organizationId,
      companyId,
      rows.map((row) => row.id),
    );

    return {
      conversations: rows.map((row) =>
        this.toConversationSummary(row, {
          tags: row.contact.tagAssignments.map((assignment) => ({
            id: assignment.tag.id,
            name: assignment.tag.name,
            color: assignment.tag.color,
          })),
          aiHandoverState: row.aiState?.handoverState ?? null,
          preview: previews.get(row.id) ?? null,
        }),
      ),
      total,
      page,
      pageSize,
      counts,
    };
  }

  /**
   * Badge counts for the view tabs. They honour the *other* active filters
   * (assignment, tag, priority) so a tab never promises work the current
   * filter would hide.
   */
  private async viewCounts(
    organizationId: string,
    companyId: string,
    query: ListConversationsQuery,
    currentUserId?: string,
  ): Promise<ConversationListResult<ConversationSummary>['counts']> {
    const base = { ...query, search: undefined };
    const context = { organizationId, companyId, currentUserId };
    const [open, unread, pending, resolved] = await Promise.all([
      this.prisma.conversation.count({ where: conversationWhere({ ...base, view: 'open' }, context) }),
      this.prisma.conversation.count({ where: conversationWhere({ ...base, view: 'unread' }, context) }),
      this.prisma.conversation.count({ where: conversationWhere({ ...base, view: 'pending' }, context) }),
      this.prisma.conversation.count({ where: conversationWhere({ ...base, view: 'resolved' }, context) }),
    ]);
    return { open, unread, pending, resolved };
  }

  /**
   * The latest message of each conversation on the page, in one query.
   *
   * `DISTINCT ON` is PostgreSQL's direct answer to "the newest row per
   * group" and keeps this to a single index scan, rather than one query per
   * conversation.
   */
  private async latestMessagePreviews(
    organizationId: string,
    companyId: string,
    conversationIds: string[],
  ): Promise<Map<string, { body: string | null; direction: 'INBOUND' | 'OUTBOUND'; type: string }>> {
    if (conversationIds.length === 0) return new Map();
    const rows = await this.prisma.$queryRaw<
      Array<{ conversationId: string; body: string | null; caption: string | null; direction: 'INBOUND' | 'OUTBOUND'; type: string }>
    >(Prisma.sql`
      SELECT DISTINCT ON (m."conversation_id")
             m."conversation_id" AS "conversationId",
             m."body",
             m."caption",
             m."direction"::text AS "direction",
             m."type"::text AS "type"
        FROM "messages" AS m
       WHERE m."organization_id" = ${organizationId}::uuid
         AND m."company_id" = ${companyId}::uuid
         AND m."conversation_id" IN (${Prisma.join(conversationIds.map((id) => Prisma.sql`${id}::uuid`))})
       ORDER BY m."conversation_id", m."created_at" DESC
    `);
    return new Map(
      rows.map((row) => [
        row.conversationId,
        { body: row.body ?? row.caption ?? null, direction: row.direction, type: row.type },
      ]),
    );
  }

  /**
   * Soft-archive: hides the conversation from the active Inbox without
   * touching a single message. Reversible via restoreConversation, and
   * implicitly reversed by any new activity (see the `archivedAt: null`
   * resets in sendReply/startConversation and WebhooksService/
   * TemplatesService) — an archived thread that gets a new message is
   * treated as active again, matching how most inboxes behave.
   */
  public async archiveConversation(
    organizationId: string,
    companyId: string,
    conversationId: string,
    actorUserId: string,
  ): Promise<ConversationSummary> {
    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    const updated = await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: { archivedAt: new Date(), archivedByUserId: actorUserId },
      include: { contact: true, assignedTo: true },
    });
    return this.toConversationSummary(updated);
  }

  public async restoreConversation(
    organizationId: string,
    companyId: string,
    conversationId: string,
  ): Promise<ConversationSummary> {
    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    const updated = await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: { archivedAt: null, archivedByUserId: null },
      include: { contact: true, assignedTo: true },
    });
    return this.toConversationSummary(updated);
  }

  /**
   * Assigns (or reassigns) a conversation to a teammate. The target must
   * hold an ACTIVE CompanyMembership in this exact organization/company —
   * never trusted from the caller, since `User` has no per-tenant composite
   * key for the schema itself to enforce this (same reasoning as every
   * other bare User FK on this model, e.g. archivedByUserId). Returns the
   * previous assignee alongside the result purely so the controller can
   * record it on the audit event without a second read.
   */
  public async assignConversation(
    organizationId: string,
    companyId: string,
    conversationId: string,
    assigneeUserId: string,
  ): Promise<{ conversation: ConversationSummary; previousAssigneeUserId: string | null }> {
    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    const previousAssigneeUserId = conversation.assignedToUserId;

    const membership = await this.prisma.companyMembership.findFirst({
      where: { organizationId, companyId, userId: assigneeUserId, status: 'ACTIVE' },
    });
    if (!membership) {
      throw new BadRequestException('That member is not part of this workspace.');
    }

    const updated = await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: { assignedToUserId: assigneeUserId },
      include: { contact: true, assignedTo: true },
    });
    return { conversation: this.toConversationSummary(updated), previousAssigneeUserId };
  }

  /** Clears assignment back to Unassigned. Idempotent — unassigning an already-unassigned conversation is a clean no-op success. */
  public async unassignConversation(
    organizationId: string,
    companyId: string,
    conversationId: string,
  ): Promise<{ conversation: ConversationSummary; previousAssigneeUserId: string | null }> {
    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    const previousAssigneeUserId = conversation.assignedToUserId;
    const updated = await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: { assignedToUserId: null },
      include: { contact: true, assignedTo: true },
    });
    return { conversation: this.toConversationSummary(updated), previousAssigneeUserId };
  }

  /**
   * Irreversible. Deletes the conversation and — via the Message→
   * Conversation `onDelete: Cascade` relation — every message in it, scoped
   * to this workspace only. The contact itself is never touched here.
   */
  public async deleteConversationPermanently(
    organizationId: string,
    companyId: string,
    conversationId: string,
  ): Promise<void> {
    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    await this.prisma.conversation.delete({ where: { id: conversation.id } });
  }

  /**
   * One page of a conversation's messages, newest-page-first.
   *
   * Opening a conversation must land on the *latest* message, so the default
   * page is the newest `limit` messages returned in ascending order — the
   * client can render them and scroll to the bottom without first walking
   * the whole history. `before` pages backwards for upward history loading.
   */
  public async listMessages(
    organizationId: string,
    companyId: string,
    conversationId: string,
    query: ListMessagesQuery = { limit: MESSAGE_PAGE_SIZE },
  ): Promise<{
    conversation: ConversationSummary;
    messages: MessageSummary[];
    hasMoreBefore: boolean;
    oldestMessageId: string | null;
  }> {
    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    const limit = query.limit ?? MESSAGE_PAGE_SIZE;

    // The cursor is resolved to its timestamp so paging is stable even when
    // two messages share a millisecond (id breaks the tie).
    const cursorId = query.after ?? query.before;
    let cursorCreatedAt: Date | null = null;
    if (cursorId) {
      const cursor = await this.prisma.message.findFirst({
        where: { organizationId, companyId, conversationId, id: cursorId },
        select: { createdAt: true },
      });
      if (!cursor) throw new NotFoundException('That message is not part of this conversation.');
      cursorCreatedAt = cursor.createdAt;
    }

    // Polling asks "what has arrived since?" and gets only that — oldest
    // first, and an empty array when nothing has.
    if (query.after) {
      const since = await this.prisma.message.findMany({
        where: {
          organizationId,
          companyId,
          conversationId,
          OR: [
            { createdAt: { gt: cursorCreatedAt! } },
            { createdAt: cursorCreatedAt!, id: { gt: query.after } },
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
      });
      const aiSince = new Set(
        (
          await this.prisma.aiGeneration.findMany({
            where: {
              organizationId,
              companyId,
              conversationId,
              outboundMessageId: { in: since.map((message) => message.id) },
            },
            select: { outboundMessageId: true },
          })
        ).map((row) => row.outboundMessageId as string),
      );
      return {
        conversation: this.toConversationSummary(conversation),
        messages: since.map((message) => this.toMessageSummary(message, aiSince.has(message.id))),
        // Only meaningful for a backwards page; polling never pages upward.
        hasMoreBefore: false,
        oldestMessageId: since[0]?.id ?? null,
      };
    }

    // Fetch newest-first so "the latest page" is a simple take, then flip to
    // chronological order for rendering. One extra row answers "is there
    // more above?" without a second count query.
    const rows = await this.prisma.message.findMany({
      where: {
        organizationId,
        companyId,
        conversationId,
        ...(cursorCreatedAt
          ? {
              OR: [
                { createdAt: { lt: cursorCreatedAt } },
                { createdAt: cursorCreatedAt, id: { lt: query.before! } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const hasMoreBefore = rows.length > limit;
    const page = (hasMoreBefore ? rows.slice(0, limit) : rows).reverse();

    // Which of these replies the agent wrote. Read straight from the
    // generation rows: AiModule imports this one, so the dependency may not
    // point the other way.
    const aiWritten = new Set(
      (
        await this.prisma.aiGeneration.findMany({
          where: {
            organizationId,
            companyId,
            conversationId,
            outboundMessageId: { in: page.map((message) => message.id) },
          },
          select: { outboundMessageId: true },
        })
      ).map((row) => row.outboundMessageId as string),
    );

    return {
      conversation: this.toConversationSummary(conversation),
      messages: page.map((message) => this.toMessageSummary(message, aiWritten.has(message.id))),
      hasMoreBefore,
      oldestMessageId: page[0]?.id ?? null,
    };
  }

  public async sendReply(params: SendReplyParams): Promise<MessageSummary> {
    const { organizationId, companyId, conversationId, createdByUserId, source, input } = params;

    if (input.clientRequestId) {
      const existing = await this.prisma.message.findUnique({
        where: {
          organizationId_companyId_clientRequestId: {
            organizationId,
            companyId,
            clientRequestId: input.clientRequestId,
          },
        },
      });
      if (existing) return this.toMessageSummary(existing);
    }

    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    if (!isCustomerServiceWindowOpen(conversation.lastInboundAt)) {
      throw new ForbiddenException(
        'The 24-hour customer-service window is closed for this conversation — only approved templates can be sent.',
      );
    }

    const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );
    if (!connection.phoneNumberId) {
      throw new ConflictException('No phone number is linked to this connection yet.');
    }

    // Reserved here, after every check that could still reject this send
    // (connection, customer-service window, contact quota), so a refusal
    // never consumes monthly allowance. One logical send = one unit; a
    // Meta failure later does not reserve again.
    await this.outboundQuota.reserve(organizationId, companyId);

    // Outbox row first, status PENDING — see TemplatesService.sendTemplate
    // for the same reconcilable-outbox rationale.
    const clientRequestId = input.clientRequestId ?? randomUUID();
    let message: Message;
    try {
      message = await this.prisma.message.create({
        data: {
          organizationId,
          companyId,
          conversationId: conversation.id,
          contactId: conversation.contactId,
          createdByUserId,
          direction: 'OUTBOUND',
          type: 'TEXT',
          status: 'PENDING',
          source,
          body: input.body,
          clientRequestId,
        },
      });
    } catch (error) {
      // Another caller inserted this exact send between the lookup above and
      // this insert. The unique index is what actually makes the send
      // idempotent, so the loser returns the winner's message rather than
      // reporting a failure the caller would compensate for.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const winner = await this.prisma.message.findUnique({
          where: { organizationId_companyId_clientRequestId: { organizationId, companyId, clientRequestId } },
        });
        if (winner) return this.toMessageSummary(winner);
      }
      throw error;
    }

    try {
      const result = await this.metaClient.sendTextMessage(
        connection.phoneNumberId,
        accessToken,
        conversation.contact.waId,
        input.body,
      );
      message = await this.outboundEvents.updateMessageAndEmit('message.sent', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'SENT', metaMessageId: result.metaMessageId, sentAt: new Date() },
        }),
      );
      const now = new Date();
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: now,
          archivedAt: null,
          archivedByUserId: null,
          ...this.humanResponseUpdate(conversation, now, createdByUserId ?? null),
        },
      });
      await this.prisma.contact.update({
        where: { id: conversation.contactId },
        data: { lastMessageAt: now, lastContactedAt: now },
      });
    } catch (error) {
      const safeMessage = error instanceof MetaApiError ? error.message : 'Meta rejected this message.';
      message = await this.outboundEvents.updateMessageAndEmit('message.failed', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'FAILED', failedAt: new Date(), safeErrorMessage: safeMessage.slice(0, 300) },
        }),
      );
      throw metaSendFailure(error, safeMessage);
    }

    return this.toMessageSummary(message);
  }

  /**
   * Outgoing image reply — same reconcilable-outbox shape as sendReply
   * (PENDING row created first, then updated to SENT/FAILED), extended
   * with an upload-then-send two-step Meta interaction. If the upload
   * succeeds but the send fails, the row still ends up FAILED — a
   * media id being consumed on Meta's side never surfaces as a
   * successfully sent message on ours.
   */
  public async sendImageReply(params: SendImageReplyParams): Promise<MessageSummary> {
    const { organizationId, companyId, conversationId, createdByUserId, file, caption, clientRequestId } = params;

    if (clientRequestId) {
      const existing = await this.prisma.message.findUnique({
        where: {
          organizationId_companyId_clientRequestId: { organizationId, companyId, clientRequestId },
        },
      });
      if (existing) return this.toMessageSummary(existing);
    }

    if (file.buffer.length === 0) {
      throw new BadRequestException('The selected file is empty.');
    }
    if (!ALLOWED_OUTGOING_IMAGE_MIME_TYPES.has(file.mimeType)) {
      throw new BadRequestException('Only JPEG or PNG images are supported.');
    }
    if (file.buffer.length > MAX_OUTGOING_IMAGE_BYTES) {
      throw new BadRequestException('Images must be 5 MB or smaller.');
    }

    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    if (!isCustomerServiceWindowOpen(conversation.lastInboundAt)) {
      throw new ForbiddenException(
        'The 24-hour customer-service window is closed for this conversation — only approved templates can be sent.',
      );
    }

    const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );
    if (!connection.phoneNumberId) {
      throw new ConflictException('No phone number is linked to this connection yet.');
    }

    // Reserved here, after every check that could still reject this send
    // (connection, customer-service window, contact quota), so a refusal
    // never consumes monthly allowance. One logical send = one unit; a
    // Meta failure later does not reserve again.
    await this.outboundQuota.reserve(organizationId, companyId);

    // Outbox row first, status PENDING — see sendReply for the same
    // reconcilable-outbox rationale. mediaId is only ever written once we
    // actually have one (on success) — never guessed or reserved ahead of time.
    let message = await this.prisma.message.create({
      data: {
        organizationId,
        companyId,
        conversationId: conversation.id,
        contactId: conversation.contactId,
        createdByUserId,
        direction: 'OUTBOUND',
        type: 'IMAGE',
        status: 'PENDING',
        // Media replies are only ever sent by a signed-in teammate.
        source: 'HUMAN_INBOX',
        caption: caption ?? null,
        clientRequestId: clientRequestId ?? randomUUID(),
      },
    });

    try {
      const uploaded = await this.metaClient.uploadMedia(connection.phoneNumberId, accessToken, {
        buffer: file.buffer,
        mimeType: file.mimeType,
      });
      const result = await this.metaClient.sendImageMessage(
        connection.phoneNumberId,
        accessToken,
        conversation.contact.waId,
        uploaded.mediaId,
        caption ?? null,
      );
      message = await this.outboundEvents.updateMessageAndEmit('message.sent', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: {
            status: 'SENT',
            metaMessageId: result.metaMessageId,
            mediaId: uploaded.mediaId,
            mimeType: file.mimeType,
            sentAt: new Date(),
          },
        }),
      );
      const now = new Date();
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: now,
          archivedAt: null,
          archivedByUserId: null,
          ...this.humanResponseUpdate(conversation, now, createdByUserId ?? null),
        },
      });
      await this.prisma.contact.update({
        where: { id: conversation.contactId },
        data: { lastMessageAt: now, lastContactedAt: now },
      });
    } catch (error) {
      const safeMessage = error instanceof MetaApiError ? error.message : 'Meta rejected this image.';
      message = await this.outboundEvents.updateMessageAndEmit('message.failed', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'FAILED', failedAt: new Date(), safeErrorMessage: safeMessage.slice(0, 300) },
        }),
      );
      throw metaSendFailure(error, safeMessage);
    }

    return this.toMessageSummary(message);
  }

  /**
   * Outgoing audio/voice-note reply — same reconcilable-outbox shape and
   * upload-then-send flow as sendImageReply. Deliberately has no caption
   * parameter: Meta's audio message object has no caption field.
   */
  public async sendAudioReply(params: SendAudioReplyParams): Promise<MessageSummary> {
    const { organizationId, companyId, conversationId, createdByUserId, file, clientRequestId } = params;

    if (clientRequestId) {
      const existing = await this.prisma.message.findUnique({
        where: {
          organizationId_companyId_clientRequestId: { organizationId, companyId, clientRequestId },
        },
      });
      if (existing) return this.toMessageSummary(existing);
    }

    if (file.buffer.length === 0) {
      throw new BadRequestException('The selected file is empty.');
    }
    if (!ALLOWED_OUTGOING_AUDIO_MIME_TYPES.has(file.mimeType)) {
      throw new BadRequestException('Only AAC, AMR, MP3, MP4, or OGG/Opus audio files are supported.');
    }
    if (file.buffer.length > MAX_OUTGOING_AUDIO_BYTES) {
      throw new BadRequestException('Audio files must be 16 MB or smaller.');
    }

    const conversation = await this.requireConversation(organizationId, companyId, conversationId);
    if (!isCustomerServiceWindowOpen(conversation.lastInboundAt)) {
      throw new ForbiddenException(
        'The 24-hour customer-service window is closed for this conversation — only approved templates can be sent.',
      );
    }

    const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );
    if (!connection.phoneNumberId) {
      throw new ConflictException('No phone number is linked to this connection yet.');
    }

    // Reserved here, after every check that could still reject this send
    // (connection, customer-service window, contact quota), so a refusal
    // never consumes monthly allowance. One logical send = one unit; a
    // Meta failure later does not reserve again.
    await this.outboundQuota.reserve(organizationId, companyId);

    // Outbox row first, status PENDING — see sendReply/sendImageReply for
    // the same reconcilable-outbox rationale.
    let message = await this.prisma.message.create({
      data: {
        organizationId,
        companyId,
        conversationId: conversation.id,
        contactId: conversation.contactId,
        createdByUserId,
        direction: 'OUTBOUND',
        type: 'AUDIO',
        status: 'PENDING',
        // Voice notes are only ever sent by a signed-in teammate.
        source: 'HUMAN_INBOX',
        clientRequestId: clientRequestId ?? randomUUID(),
      },
    });

    try {
      const uploaded = await this.metaClient.uploadMedia(connection.phoneNumberId, accessToken, {
        buffer: file.buffer,
        mimeType: file.mimeType,
      });
      const result = await this.metaClient.sendAudioMessage(
        connection.phoneNumberId,
        accessToken,
        conversation.contact.waId,
        uploaded.mediaId,
      );
      message = await this.outboundEvents.updateMessageAndEmit('message.sent', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: {
            status: 'SENT',
            metaMessageId: result.metaMessageId,
            mediaId: uploaded.mediaId,
            mimeType: file.mimeType,
            sentAt: new Date(),
          },
        }),
      );
      const now = new Date();
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: now,
          archivedAt: null,
          archivedByUserId: null,
          ...this.humanResponseUpdate(conversation, now, createdByUserId ?? null),
        },
      });
      await this.prisma.contact.update({
        where: { id: conversation.contactId },
        data: { lastMessageAt: now, lastContactedAt: now },
      });
    } catch (error) {
      const safeMessage = error instanceof MetaApiError ? error.message : 'Meta rejected this audio message.';
      message = await this.outboundEvents.updateMessageAndEmit('message.failed', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'FAILED', failedAt: new Date(), safeErrorMessage: safeMessage.slice(0, 300) },
        }),
      );
      throw metaSendFailure(error, safeMessage);
    }

    return this.toMessageSummary(message);
  }

  /**
   * "New message" free-form flow: finds-or-creates the contact/conversation
   * for the destination number, then sends free-form text. Only succeeds if
   * the 24h customer-service window is already open for that contact — a
   * genuinely new contact (no prior inbound) can never satisfy that, which
   * is exactly Meta's rule (business-initiated conversations must use an
   * approved template; see TemplatesService.sendTemplate for that path).
   */
  public async startConversation(
    params: StartConversationParams,
  ): Promise<{ conversation: ConversationSummary; message: MessageSummary }> {
    const { organizationId, companyId, createdByUserId, source, input } = params;

    if (input.clientRequestId) {
      const existing = await this.prisma.message.findUnique({
        where: {
          organizationId_companyId_clientRequestId: {
            organizationId,
            companyId,
            clientRequestId: input.clientRequestId,
          },
        },
        include: { conversation: { include: { contact: true, assignedTo: true } } },
      });
      if (existing) {
        return {
          conversation: this.toConversationSummary(existing.conversation),
          message: this.toMessageSummary(existing),
        };
      }
    }

    const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );
    if (!connection.phoneNumberId) {
      throw new ConflictException('No phone number is linked to this connection yet.');
    }

    const waId = input.to.replace(/^\+/, '');

    // `contactName` only ever names a brand-new contact — an existing
    // contact's name is never silently overwritten by a send. Reaching an
    // existing contact costs no quota (so an over-quota workspace can still
    // reply to everyone it already knows); a brand-new destination needs a
    // free contact slot on the plan.
    const contact = await this.contactQuota.findOrCreateContact({
      organizationId,
      companyId,
      waId,
      displayName: input.contactName ?? null,
      createdByUserId,
    });
    const conversationRow = await this.prisma.conversation.upsert({
      where: { organizationId_companyId_contactId: { organizationId, companyId, contactId: contact.id } },
      update: { archivedAt: null, archivedByUserId: null },
      create: { organizationId, companyId, connectionId: connection.id, contactId: contact.id },
      include: { assignedTo: true },
    });
    // A pre-existing conversation may already carry an assignment (e.g. a
    // teammate reaches a previously-assigned contact via "New message") —
    // included above so it's never silently dropped in this response.
    const conversation: ConversationWithContact = { ...conversationRow, contact };

    if (!isCustomerServiceWindowOpen(conversation.lastInboundAt)) {
      throw new ForbiddenException(
        'The 24-hour customer-service window is closed for this contact — send an approved template instead.',
      );
    }

    // Reserved here, after every check that could still reject this send
    // (connection, customer-service window, contact quota), so a refusal
    // never consumes monthly allowance. One logical send = one unit; a
    // Meta failure later does not reserve again.
    await this.outboundQuota.reserve(organizationId, companyId);
    let message = await this.prisma.message.create({
      data: {
        organizationId,
        companyId,
        conversationId: conversation.id,
        contactId: contact.id,
        createdByUserId,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: 'PENDING',
        source,
        body: input.body,
        clientRequestId: input.clientRequestId ?? randomUUID(),
      },
    });

    try {
      const result = await this.metaClient.sendTextMessage(connection.phoneNumberId, accessToken, waId, input.body);
      message = await this.outboundEvents.updateMessageAndEmit('message.sent', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'SENT', metaMessageId: result.metaMessageId, sentAt: new Date() },
        }),
      );
      const now = new Date();
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: now, ...this.humanResponseUpdate(conversation, now, createdByUserId ?? null) },
      });
      await this.prisma.contact.update({
        where: { id: contact.id },
        data: { lastMessageAt: now, lastContactedAt: now },
      });
    } catch (error) {
      const safeMessage = error instanceof MetaApiError ? error.message : 'Meta rejected this message.';
      message = await this.outboundEvents.updateMessageAndEmit('message.failed', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'FAILED', failedAt: new Date(), safeErrorMessage: safeMessage.slice(0, 300) },
        }),
      );
      throw metaSendFailure(error, safeMessage);
    }

    return { conversation: this.toConversationSummary(conversation), message: this.toMessageSummary(message) };
  }

  /**
   * Current delivery status for a few messages in one conversation — what
   * the open Inbox thread polls so ✓ → ✓✓ → read moves without reloading
   * the thread.
   *
   * Kept deliberately small because it runs every few seconds: the ids are
   * primary keys (capped by the query schema), the tenant and conversation
   * columns scope them, and only four scalar columns are read — never a
   * body, caption or media reference. An id from another conversation or
   * workspace simply is not returned.
   */
  public async getMessageStatuses(
    organizationId: string,
    companyId: string,
    conversationId: string,
    ids: string[],
  ): Promise<MessageStatusUpdate[]> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: conversationId } },
      select: { id: true },
    });
    if (!conversation) {
      throw new NotFoundException('Conversation not found in this workspace.');
    }
    const rows = await this.prisma.message.findMany({
      where: { organizationId, companyId, conversationId, id: { in: ids } },
      select: { id: true, status: true, updatedAt: true, clientRequestId: true },
    });
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      updatedAt: row.updatedAt.toISOString(),
      clientRequestId: row.clientRequestId,
    }));
  }

  /**
   * Downloads an inbound or outbound IMAGE/AUDIO message's bytes on demand
   * for the Web inbox to display. Never persists (or returns to the
   * caller) the temporary Meta CDN URL — only the raw bytes and mime type,
   * fetched fresh on every call via HttpMetaGraphClient.getMedia. Scoped
   * to the tenant exactly like every other InboxService read.
   */
  public async getMessageMedia(
    organizationId: string,
    companyId: string,
    messageId: string,
  ): Promise<MediaFile> {
    const message = await this.prisma.message.findFirst({
      where: { organizationId, companyId, id: messageId },
    });
    if (!message || !RETRIEVABLE_MEDIA_MESSAGE_TYPES.has(message.type) || !message.mediaId) {
      throw new NotFoundException('This message has no media to display.');
    }

    const { accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );

    const media = await this.metaClient.getMedia(message.mediaId, accessToken);
    return { data: media.data, mimeType: message.mimeType ?? media.mimeType };
  }

  private async requireConversation(
    organizationId: string,
    companyId: string,
    conversationId: string,
  ): Promise<ConversationWithContact> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: conversationId } },
      include: { contact: true, assignedTo: true },
    });
    if (!conversation) {
      throw new NotFoundException('Conversation not found in this workspace.');
    }
    return conversation;
  }


  /**
   * Records the operational metrics an outbound message implies.
   *
   * `createdByUserId` is what distinguishes a human from everything else:
   * the AI agent, automations and campaigns all send with a null user, so
   * only a signed-in teammate moves the human-response figures. The
   * durations measure from the inbound message that was waiting, which is
   * why a reply with no preceding inbound records nothing.
   */
  private humanResponseUpdate(
    conversation: { lastInboundAt: Date | null; lastHumanOutboundAt: Date | null; firstHumanResponseMs: number | null },
    now: Date,
    createdByUserId: string | null,
  ): HumanResponseUpdate {
    const update: HumanResponseUpdate = { lastOutboundAt: now };
    if (!createdByUserId) return update;

    update.lastHumanOutboundAt = now;
    const inboundAt = conversation.lastInboundAt;
    // Only count a reply that actually answered a waiting customer message.
    if (inboundAt && (!conversation.lastHumanOutboundAt || conversation.lastHumanOutboundAt < inboundAt)) {
      const elapsed = now.getTime() - inboundAt.getTime();
      if (elapsed >= 0) {
        update.lastHumanResponseMs = elapsed;
        if (conversation.firstHumanResponseMs === null) update.firstHumanResponseMs = elapsed;
      }
    }
    return update;
  }

  private toConversationSummary(
    row: ConversationWithContact,
    extra: {
      tags?: Array<{ id: string; name: string; color: string }>;
      aiHandoverState?: 'AI' | 'HUMAN' | 'PAUSED' | null;
      preview?: { body: string | null; direction: 'INBOUND' | 'OUTBOUND'; type: string } | null;
    } = {},
  ): ConversationSummary {
    return {
      id: row.id,
      contactId: row.contactId,
      contactWaId: row.contact.waId,
      contactDisplayName: row.contact.displayName,
      status: row.status,
      unreadCount: row.unreadCount,
      lastInboundAt: row.lastInboundAt?.toISOString() ?? null,
      lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
      customerServiceWindowOpen: isCustomerServiceWindowOpen(row.lastInboundAt),
      archivedAt: row.archivedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      assignedTo: row.assignedTo
        ? { userId: row.assignedTo.id, displayName: row.assignedTo.displayName, email: row.assignedTo.email }
        : null,
      priority: row.priority,
      contact: {
        email: row.contact.email,
        companyName: row.contact.companyName,
        city: row.contact.city,
        notes: row.contact.notes,
        createdAt: row.contact.createdAt.toISOString(),
        lastContactedAt: row.contact.lastContactedAt?.toISOString() ?? null,
      },
      lastOutboundAt: row.lastOutboundAt?.toISOString() ?? null,
      lastHumanOutboundAt: row.lastHumanOutboundAt?.toISOString() ?? null,
      firstHumanResponseMs: row.firstHumanResponseMs,
      lastHumanResponseMs: row.lastHumanResponseMs,
      ...(extra.tags ? { tags: extra.tags } : {}),
      ...(extra.aiHandoverState !== undefined ? { aiHandoverState: extra.aiHandoverState } : {}),
      ...(extra.preview
        ? {
            lastMessagePreview: previewText(extra.preview),
            lastMessageDirection: extra.preview.direction,
          }
        : {}),
    };
  }

  private toMessageSummary(message: Message, aiGenerated = false): MessageSummary {
    return {
      aiGenerated,
      id: message.id,
      conversationId: message.conversationId,
      direction: message.direction,
      type: message.type,
      status: message.status,
      body: message.body,
      caption: message.caption,
      templateName: null,
      metaMessageId: message.metaMessageId,
      safeErrorMessage: message.safeErrorMessage,
      sentAt: message.sentAt?.toISOString() ?? null,
      deliveredAt: message.deliveredAt?.toISOString() ?? null,
      readAt: message.readAt?.toISOString() ?? null,
      failedAt: message.failedAt?.toISOString() ?? null,
      clientRequestId: message.clientRequestId,
      createdAt: message.createdAt.toISOString(),
    };
  }
}
