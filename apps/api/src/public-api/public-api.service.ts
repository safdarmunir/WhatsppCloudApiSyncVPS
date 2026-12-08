import { ConflictException, ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma, type Contact, type Conversation, type Message } from '@cloudvision/database';
import {
  CUSTOMER_SERVICE_WINDOW_MS,
  type PublicListContactsQuery,
  type PublicListConversationsQuery,
  type PublicSendTemplateInput,
  type PublicSendTextInput,
} from '@cloudvision/shared';
import { isContactLimitError } from '../entitlements/contact-quota.service';
import { isOutboundMessageLimitError } from '../entitlements/outbound-message-quota.service';
import { InboxService } from '../inbox/inbox.service';
import { PrismaService } from '../prisma/prisma.service';
import { TemplatesService } from '../templates/templates.service';
import { PublicApiError, type ApiClient } from './api-key.guard';
import { IdempotencyService } from './idempotency.service';

export interface PublicMessage {
  id: string;
  status: string;
  direction: string;
  type: string;
  to: string;
  text: string | null;
  templateId: string | null;
  providerMessageId: string | null;
  conversationId: string;
  contactId: string;
  errorMessage: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface PublicContact {
  id: string;
  waId: string;
  phone: string;
  name: string | null;
  email: string | null;
  companyName: string | null;
  city: string | null;
  tags: string[];
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicConversation {
  id: string;
  status: 'open' | 'closed';
  contact: { id: string; waId: string; phone: string; name: string | null };
  unreadCount: number;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  customerServiceWindow: { open: boolean; expiresAt: string | null };
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Page<T> {
  data: T[];
  pagination: { limit: number; hasMore: boolean; nextCursor: string | null };
}

export interface SendResult {
  message: PublicMessage;
  replayed: boolean;
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

function toPublicMessage(message: Message & { contact: Pick<Contact, 'waId'> }): PublicMessage {
  return {
    id: message.id,
    status: message.status,
    direction: message.direction,
    type: message.type,
    to: `+${message.contact.waId}`,
    text: message.body,
    templateId: message.templateId,
    providerMessageId: message.metaMessageId,
    conversationId: message.conversationId,
    contactId: message.contactId,
    errorMessage: message.status === 'FAILED' ? message.safeErrorMessage : null,
    createdAt: message.createdAt.toISOString(),
    sentAt: iso(message.sentAt),
  };
}

function toPublicContact(contact: Contact): PublicContact {
  return {
    id: contact.id,
    waId: contact.waId,
    phone: `+${contact.waId}`,
    name: contact.displayName,
    email: contact.email,
    companyName: contact.companyName,
    city: contact.city,
    tags: contact.tags,
    lastMessageAt: iso(contact.lastMessageAt),
    createdAt: contact.createdAt.toISOString(),
    updatedAt: contact.updatedAt.toISOString(),
  };
}

function toPublicConversation(conversation: Conversation & { contact: Contact }, now = Date.now()): PublicConversation {
  const expiresAt = conversation.lastInboundAt
    ? new Date(conversation.lastInboundAt.getTime() + CUSTOMER_SERVICE_WINDOW_MS)
    : null;
  return {
    id: conversation.id,
    status: conversation.status === 'OPEN' ? 'open' : 'closed',
    contact: {
      id: conversation.contact.id,
      waId: conversation.contact.waId,
      phone: `+${conversation.contact.waId}`,
      name: conversation.contact.displayName,
    },
    unreadCount: conversation.unreadCount,
    lastMessageAt: iso(conversation.lastMessageAt),
    lastInboundAt: iso(conversation.lastInboundAt),
    customerServiceWindow: { open: !!expiresAt && expiresAt.getTime() >= now, expiresAt: iso(expiresAt) },
    archived: conversation.archivedAt !== null,
    createdAt: conversation.createdAt.toISOString(),
    updatedAt: conversation.updatedAt.toISOString(),
  };
}

interface Cursor {
  /** The row's created_at exactly as PostgreSQL renders it (microsecond precision). */
  t: string;
  i: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** PostgreSQL's text form of a timestamptz, e.g. "2026-09-13 16:55:01.123456+00". */
const PG_TIMESTAMPTZ = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)$/;

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): Cursor | null {
  if (value === undefined) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (
      typeof parsed.t === 'string' &&
      PG_TIMESTAMPTZ.test(parsed.t) &&
      typeof parsed.i === 'string' &&
      UUID.test(parsed.i)
    ) {
      return { t: parsed.t, i: parsed.i };
    }
  } catch {
    // fall through
  }
  throw new PublicApiError(HttpStatus.BAD_REQUEST, 'invalid_cursor', 'The cursor is invalid. Use nextCursor from a previous response.');
}

/**
 * The public /v1 API's application layer. Every operation takes its tenant
 * from the authenticated ApiClient — never from the request — and delegates
 * sending to the same services the CloudVision inbox uses, so the 24-hour
 * customer-service window, template approval, template parameter validation,
 * outbound webhook events and clientRequestId deduplication all apply
 * unchanged.
 */
@Injectable()
export class PublicApiService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly inbox: InboxService,
    private readonly templates: TemplatesService,
    private readonly idempotency: IdempotencyService,
  ) {}

  public async sendText(client: ApiClient, input: PublicSendTextInput, idempotencyKey: string | undefined): Promise<SendResult> {
    const { clientRequestId } = await this.idempotency.resolve(client, 'messages.text', idempotencyKey, input);
    const existing = await this.findByClientRequestId(client, clientRequestId);
    if (existing) return this.replay(existing);

    await this.assertWhatsAppConnected(client);
    try {
      await this.inbox.startConversation({
        organizationId: client.organizationId,
        companyId: client.companyId,
        createdByUserId: null,
        source: 'PUBLIC_API',
        input: { to: input.to, body: input.text, clientRequestId, contactName: input.contactName },
      });
    } catch (error) {
      return this.handleSendError(client, clientRequestId, error, 'text');
    }
    return { message: toPublicMessage(await this.requireByClientRequestId(client, clientRequestId)), replayed: false };
  }

  public async sendTemplate(
    client: ApiClient,
    input: PublicSendTemplateInput,
    idempotencyKey: string | undefined,
  ): Promise<SendResult> {
    const { clientRequestId } = await this.idempotency.resolve(client, 'messages.template', idempotencyKey, input);
    const existing = await this.findByClientRequestId(client, clientRequestId);
    if (existing) return this.replay(existing);

    // Looked up inside the key's own workspace: another tenant's template id
    // is indistinguishable from one that does not exist.
    const template = await this.prisma.whatsAppTemplate.findUnique({
      where: {
        organizationId_companyId_id: { organizationId: client.organizationId, companyId: client.companyId, id: input.templateId },
      },
    });
    if (!template) {
      throw new PublicApiError(HttpStatus.NOT_FOUND, 'template_not_found', 'No template with this id exists in this workspace.');
    }
    if (template.status !== 'APPROVED') {
      throw new PublicApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'template_not_approved',
        `Template "${template.name}" is ${template.status}; only APPROVED templates can be sent.`,
      );
    }

    await this.assertWhatsAppConnected(client);
    try {
      await this.templates.sendTemplate({
        organizationId: client.organizationId,
        companyId: client.companyId,
        createdByUserId: null,
        source: 'PUBLIC_API',
        input: {
          to: input.to,
          templateName: template.name,
          language: template.language,
          bodyParameters: input.bodyParameters,
          headerParameter: input.headerParameter,
          buttonParameters: input.buttonParameters,
          clientRequestId,
          contactName: input.contactName,
        },
      });
    } catch (error) {
      return this.handleSendError(client, clientRequestId, error, 'template');
    }
    return { message: toPublicMessage(await this.requireByClientRequestId(client, clientRequestId)), replayed: false };
  }

  public async listContacts(client: ApiClient, query: PublicListContactsQuery): Promise<Page<PublicContact>> {
    const cursor = decodeCursor(query.cursor);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; createdAt: string }>>(Prisma.sql`
      SELECT "id", "created_at"::text AS "createdAt"
        FROM "contacts"
       WHERE "organization_id" = ${client.organizationId}::uuid
         AND "company_id" = ${client.companyId}::uuid
         ${query.phone ? Prisma.sql`AND "wa_id" = ${query.phone.slice(1)}` : Prisma.empty}
         ${cursor ? Prisma.sql`AND ("created_at", "id") < (${cursor.t}::timestamptz, ${cursor.i}::uuid)` : Prisma.empty}
       ORDER BY "created_at" DESC, "id" DESC
       LIMIT ${query.limit + 1}
    `);
    const page = rows.slice(0, query.limit);
    const contacts = await this.prisma.contact.findMany({
      where: { organizationId: client.organizationId, companyId: client.companyId, id: { in: page.map((row) => row.id) } },
    });
    const byId = new Map(contacts.map((contact) => [contact.id, contact]));
    return this.paginate(rows, page, query.limit, (row) => toPublicContact(byId.get(row.id)!));
  }

  public async listConversations(client: ApiClient, query: PublicListConversationsQuery): Promise<Page<PublicConversation>> {
    const cursor = decodeCursor(query.cursor);
    const status = query.status === 'open' ? 'OPEN' : query.status === 'closed' ? 'CLOSED' : null;
    const rows = await this.prisma.$queryRaw<Array<{ id: string; createdAt: string }>>(Prisma.sql`
      SELECT "id", "created_at"::text AS "createdAt"
        FROM "conversations"
       WHERE "organization_id" = ${client.organizationId}::uuid
         AND "company_id" = ${client.companyId}::uuid
         ${status ? Prisma.sql`AND "status" = ${status}::"ConversationStatus"` : Prisma.empty}
         ${cursor ? Prisma.sql`AND ("created_at", "id") < (${cursor.t}::timestamptz, ${cursor.i}::uuid)` : Prisma.empty}
       ORDER BY "created_at" DESC, "id" DESC
       LIMIT ${query.limit + 1}
    `);
    const page = rows.slice(0, query.limit);
    const conversations = await this.prisma.conversation.findMany({
      where: { organizationId: client.organizationId, companyId: client.companyId, id: { in: page.map((row) => row.id) } },
      include: { contact: true },
    });
    const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]));
    return this.paginate(rows, page, query.limit, (row) => toPublicConversation(byId.get(row.id)!));
  }

  private paginate<T>(
    rows: Array<{ id: string; createdAt: string }>,
    page: Array<{ id: string; createdAt: string }>,
    limit: number,
    map: (row: { id: string; createdAt: string }) => T,
  ): Page<T> {
    const hasMore = rows.length > limit;
    const last = page.at(-1);
    return {
      data: page.map(map),
      pagination: { limit, hasMore, nextCursor: hasMore && last ? encodeCursor({ t: last.createdAt, i: last.id }) : null },
    };
  }

  private async assertWhatsAppConnected(client: ApiClient): Promise<void> {
    const connection = await this.prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId: client.organizationId, companyId: client.companyId } },
      select: { phoneNumberId: true, encryptedAccessToken: true },
    });
    if (!connection?.phoneNumberId || !connection.encryptedAccessToken) {
      throw new PublicApiError(
        HttpStatus.CONFLICT,
        'whatsapp_not_connected',
        'This workspace has no connected WhatsApp number.',
      );
    }
  }

  private findByClientRequestId(client: ApiClient, clientRequestId: string) {
    return this.prisma.message.findUnique({
      where: {
        organizationId_companyId_clientRequestId: {
          organizationId: client.organizationId,
          companyId: client.companyId,
          clientRequestId,
        },
      },
      include: { contact: { select: { waId: true } } },
    });
  }

  private async requireByClientRequestId(client: ApiClient, clientRequestId: string) {
    const message = await this.findByClientRequestId(client, clientRequestId);
    if (!message) throw new Error('The sent message could not be loaded.');
    return message;
  }

  /** A request whose Idempotency-Key already produced a message: return that outcome, never send again. */
  private replay(message: NonNullable<Awaited<ReturnType<PublicApiService['findByClientRequestId']>>>): SendResult {
    if (message.status === 'FAILED') throw this.sendFailed(message);
    return { message: toPublicMessage(message), replayed: true };
  }

  private sendFailed(message: Message): PublicApiError {
    return new PublicApiError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'send_failed',
      `WhatsApp did not accept the message: ${message.safeErrorMessage ?? 'unknown error'}`,
      { messageId: message.id },
    );
  }

  private async handleSendError(
    client: ApiClient,
    clientRequestId: string,
    error: unknown,
    kind: 'text' | 'template',
  ): Promise<SendResult> {
    // Two concurrent requests with the same Idempotency-Key: the second one's
    // outbox insert hits the unique clientRequestId before any Meta call.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const concurrent = await this.findByClientRequestId(client, clientRequestId);
      if (concurrent) return this.replay(concurrent);
    }
    const recorded = await this.findByClientRequestId(client, clientRequestId);
    if (recorded?.status === 'FAILED') throw this.sendFailed(recorded);

    // Must precede the text mapping below: a contact-limit denial is also a
    // ForbiddenException, and reporting it as a closed customer-service
    // window would send the caller chasing the wrong fix. It already carries
    // its own 403 + `contact_limit_reached` code, which the public API
    // exception filter renders as-is.
    if (isContactLimitError(error)) throw error;

    // Same reasoning for the monthly outbound allowance: it is a
    // ForbiddenException too, and reporting it as a closed customer-service
    // window or a template problem would point the caller at the wrong fix.
    // It already carries 403 + `outbound_message_limit_reached` with its own
    // details, which the public API exception filter renders as-is.
    if (isOutboundMessageLimitError(error)) throw error;

    if (kind === 'text' && error instanceof ForbiddenException) {
      throw new PublicApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'customer_service_window_closed',
        'The 24-hour customer-service window is closed for this contact. Send an approved template instead.',
      );
    }
    if (kind === 'template' && error instanceof ConflictException) {
      throw new PublicApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'invalid_template_parameters', error.message);
    }
    throw error;
  }
}
