import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable, Inject, NotFoundException } from '@nestjs/common';
import { Prisma, type Message, type MessageSource, type WhatsAppTemplate, type WhatsAppTemplateStatus } from '@cloudvision/database';
import type {
  CreateWhatsAppTemplateInput,
  MessageSummary,
  SendTemplateMessageInput,
  TemplateSummary,
} from '@cloudvision/shared';
import { OutboundWebhookEventsService } from '../outbound-webhooks/outbound-webhook-events.service';
import { PrismaService } from '../prisma/prisma.service';
import { ContactQuotaService } from '../entitlements/contact-quota.service';
import { OutboundMessageQuotaService } from '../entitlements/outbound-message-quota.service';
import { WhatsAppConnectionService } from '../whatsapp/whatsapp-connection.service';
import {
  META_GRAPH_CLIENT,
  MetaApiError,
  type MetaGraphClient,
  type RemoteTemplate,
} from '../whatsapp/meta-graph-client';
import { metaSendFailure } from '../whatsapp/meta-send-failure';
import { mapTemplateStatus } from './template-status';
import { buildTemplateComponents } from './template-component-builder';

/** Statuses a template may be (re)submitted from — anything else (PENDING/APPROVED/PAUSED/DISABLED/SUBMITTING) must not be resubmitted. */
const SUBMITTABLE_STATUSES: readonly WhatsAppTemplateStatus[] = ['DRAFT', 'ERROR', 'REJECTED'];
/** Bounded search for a free "_copy"/"_copy_N" name when duplicating — never an infinite loop. */
const MAX_DUPLICATE_NAME_ATTEMPTS = 50;
/** SUBMITTING means a create-on-Meta call is in flight for this row — deleting underneath it would race submitTemplate's own follow-up update. Every other status (including DRAFT, which has no Meta side at all) is safe to delete. */
const NON_DELETABLE_STATUSES: readonly WhatsAppTemplateStatus[] = ['SUBMITTING'];
/**
 * Meta's `error_subcode` for "this hsm_id/name pair no longer exists" on
 * message_templates deletion — treated as an idempotent success (see
 * deleteTemplate) rather than a real failure, since the end state (Meta has
 * no record of it) is exactly what the caller asked for.
 */
const META_TEMPLATE_ALREADY_DELETED_SUBCODE = 2388023;

interface RawTemplateComponent {
  type?: string;
  text?: string;
}

/**
 * How many distinct `{{n}}` placeholders a template's BODY has. Exported so
 * the automation graph validator checks a Send Template step's parameters
 * against exactly the same rule this service enforces at send time.
 */
export function countBodyPlaceholders(components: unknown): number {
  if (!Array.isArray(components)) return 0;
  const body = (components as RawTemplateComponent[]).find(
    (component) => component?.type?.toUpperCase() === 'BODY',
  );
  const matches = body?.text?.match(/\{\{\s*\d+\s*\}\}/g);
  return matches ? new Set(matches).size : 0;
}

function buildSendComponents(input: SendTemplateMessageInput): unknown[] | undefined {
  const components: unknown[] = [];

  if (input.headerParameter) {
    components.push({ type: 'header', parameters: [{ type: 'text', text: input.headerParameter }] });
  }
  if (input.bodyParameters && input.bodyParameters.length > 0) {
    components.push({
      type: 'body',
      parameters: input.bodyParameters.map((text) => ({ type: 'text', text })),
    });
  }
  for (const button of input.buttonParameters ?? []) {
    components.push({
      type: 'button',
      sub_type: button.type,
      index: String(button.index),
      parameters: [
        button.type === 'url'
          ? { type: 'text', text: button.payload }
          : { type: 'payload', payload: button.payload },
      ],
    });
  }

  return components.length > 0 ? components : undefined;
}

function renderTemplatePreview(templateName: string, input: SendTemplateMessageInput): string {
  const parts = [`[Template: ${templateName}]`];
  if (input.headerParameter) parts.push(`Header: ${input.headerParameter}`);
  if (input.bodyParameters?.length) parts.push(input.bodyParameters.join(' | '));
  return parts.join(' ');
}

export interface SendTemplateParams {
  organizationId: string;
  companyId: string;
  /** Null when sent through the public API (no user session). */
  createdByUserId: string | null;
  /**
   * Which execution path is sending (teammate, automation, public API) —
   * recorded as the message's durable origin. A template is the message's
   * content, never its source.
   */
  source: MessageSource;
  input: SendTemplateMessageInput;
}

export interface CreateDraftParams {
  organizationId: string;
  companyId: string;
  createdByUserId: string;
  input: CreateWhatsAppTemplateInput;
}

export interface TemplateActionParams {
  organizationId: string;
  companyId: string;
  templateId: string;
}

export interface DuplicateTemplateParams extends TemplateActionParams {
  createdByUserId: string;
}

export interface DeleteTemplateResult {
  name: string;
  language: string;
  metaTemplateId: string | null;
  /** Whether Meta was actually called — a DRAFT with no metaTemplateId is 'local' only. */
  deletedFrom: 'local' | 'meta_and_local';
}

@Injectable()
export class TemplatesService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly connectionService: WhatsAppConnectionService,
    @Inject(META_GRAPH_CLIENT) private readonly metaClient: MetaGraphClient,
    private readonly outboundEvents: OutboundWebhookEventsService,
    private readonly contactQuota: ContactQuotaService,
    private readonly outboundQuota: OutboundMessageQuotaService,
  ) {}

  public async listTemplates(organizationId: string, companyId: string): Promise<TemplateSummary[]> {
    const rows = await this.prisma.whatsAppTemplate.findMany({
      where: { organizationId, companyId },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => this.toSummary(row));
  }

  public async getTemplateById(organizationId: string, companyId: string, templateId: string): Promise<TemplateSummary> {
    const row = await this.requireTemplate(organizationId, companyId, templateId);
    return this.toSummary(row);
  }

  public async syncTemplates(
    organizationId: string,
    companyId: string,
  ): Promise<{ templates: TemplateSummary[]; syncedCount: number }> {
    const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );
    if (!connection.wabaId) {
      throw new ConflictException('No WhatsApp Business Account is linked to this connection yet.');
    }

    let remoteTemplates: RemoteTemplate[];
    try {
      remoteTemplates = await this.metaClient.listTemplates(connection.wabaId, accessToken);
    } catch (error) {
      const message =
        error instanceof MetaApiError ? error.message : 'Unable to reach Meta to sync templates.';
      throw new ConflictException(message);
    }

    const upserted: WhatsAppTemplate[] = [];
    for (const remote of remoteTemplates) {
      if (!remote.name || !remote.language) continue;
      const row = await this.prisma.whatsAppTemplate.upsert({
        where: {
          organizationId_companyId_name_language: {
            organizationId,
            companyId,
            name: remote.name,
            language: remote.language,
          },
        },
        update: {
          connectionId: connection.id,
          metaTemplateId: remote.id || null,
          category: remote.category ?? null,
          status: mapTemplateStatus(remote.status),
          components: (remote.components ?? []) as Prisma.InputJsonValue,
          statusReason: remote.rejectedReason ?? null,
          lastSyncedAt: new Date(),
        },
        create: {
          organizationId,
          companyId,
          connectionId: connection.id,
          metaTemplateId: remote.id || null,
          name: remote.name,
          language: remote.language,
          category: remote.category ?? null,
          status: mapTemplateStatus(remote.status),
          components: (remote.components ?? []) as Prisma.InputJsonValue,
          statusReason: remote.rejectedReason ?? null,
          lastSyncedAt: new Date(),
        },
      });
      upserted.push(row);
    }

    return { templates: upserted.map((row) => this.toSummary(row)), syncedCount: upserted.length };
  }

  /** Saves a new template locally as DRAFT — no Meta call yet (see submitTemplate). */
  public async createDraft(params: CreateDraftParams): Promise<TemplateSummary> {
    const { organizationId, companyId, createdByUserId, input } = params;

    const connection = await this.connectionService.getConnectionSummary(organizationId, companyId);
    if (!connection || connection.id !== input.connectionId) {
      throw new ConflictException('This WhatsApp connection does not belong to this workspace.');
    }

    const components = buildTemplateComponents(input) as Prisma.InputJsonValue;

    try {
      const row = await this.prisma.whatsAppTemplate.create({
        data: {
          organizationId,
          companyId,
          connectionId: connection.id,
          name: input.name,
          language: input.language,
          category: input.category,
          status: 'DRAFT',
          components,
          createdByUserId,
          lastSyncedAt: new Date(),
        },
      });
      return this.toSummary(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(`A template named "${input.name}" already exists in "${input.language}".`);
      }
      throw error;
    }
  }

  /**
   * Submits a DRAFT (or a previously ERROR'd/REJECTED) template to Meta.
   * Status moves DRAFT/ERROR/REJECTED → SUBMITTING (persisted before the
   * Meta call) → whatever Meta reports back (usually PENDING) or ERROR on
   * failure, with a safe reason recorded either way.
   */
  public async submitTemplate(params: TemplateActionParams): Promise<TemplateSummary> {
    const { organizationId, companyId, templateId } = params;
    const template = await this.requireTemplate(organizationId, companyId, templateId);

    if (!SUBMITTABLE_STATUSES.includes(template.status)) {
      throw new ConflictException(
        `Template "${template.name}" is ${template.status} and cannot be (re)submitted.`,
      );
    }
    if (!template.category) {
      throw new ConflictException('This template has no category set.');
    }

    const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );
    if (connection.status !== 'CONNECTED') {
      throw new ConflictException(
        'WhatsApp connection is not active — connect WhatsApp before submitting a template.',
      );
    }
    if (!connection.wabaId) {
      throw new ConflictException('No WhatsApp Business Account is linked to this connection yet.');
    }

    await this.prisma.whatsAppTemplate.update({
      where: { id: template.id },
      data: { status: 'SUBMITTING', statusReason: null },
    });

    try {
      const result = await this.metaClient.createTemplate(connection.wabaId, accessToken, {
        name: template.name,
        language: template.language,
        category: template.category,
        components: (Array.isArray(template.components) ? template.components : []) as unknown[],
      });
      const row = await this.prisma.whatsAppTemplate.update({
        where: { id: template.id },
        data: {
          metaTemplateId: result.id,
          status: mapTemplateStatus(result.status ?? 'PENDING'),
          category: result.category ?? template.category,
          statusReason: null,
          lastSyncedAt: new Date(),
        },
      });
      return this.toSummary(row);
    } catch (error) {
      const message =
        error instanceof MetaApiError ? error.message : 'Unable to submit this template to Meta.';
      await this.prisma.whatsAppTemplate.update({
        where: { id: template.id },
        data: { status: 'ERROR', statusReason: message.slice(0, 500) },
      });
      throw new ConflictException(message);
    }
  }

  /** Re-fetches this template's live status/components from Meta and updates the local row. */
  public async refreshTemplateStatus(params: TemplateActionParams): Promise<TemplateSummary> {
    const { organizationId, companyId, templateId } = params;
    const template = await this.requireTemplate(organizationId, companyId, templateId);

    if (!template.metaTemplateId) {
      throw new ConflictException('This template has not been submitted to Meta yet.');
    }

    const { accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );

    let remote: RemoteTemplate;
    try {
      remote = await this.metaClient.getTemplate(template.metaTemplateId, accessToken);
    } catch (error) {
      const message =
        error instanceof MetaApiError ? error.message : 'Unable to reach Meta to refresh this template.';
      throw new ConflictException(message);
    }

    const hasRemoteComponents = Array.isArray(remote.components) && remote.components.length > 0;
    const row = await this.prisma.whatsAppTemplate.update({
      where: { id: template.id },
      data: {
        status: mapTemplateStatus(remote.status),
        statusReason: remote.rejectedReason ?? null,
        category: remote.category ?? template.category,
        components: (hasRemoteComponents ? remote.components : template.components) as Prisma.InputJsonValue,
        lastSyncedAt: new Date(),
      },
    });
    return this.toSummary(row);
  }

  /** Clones any existing template (any status) into a new local DRAFT with a deduplicated name. */
  public async duplicateTemplate(params: DuplicateTemplateParams): Promise<TemplateSummary> {
    const { organizationId, companyId, templateId, createdByUserId } = params;
    const source = await this.requireTemplate(organizationId, companyId, templateId);

    let name: string | null = null;
    for (let attempt = 0; attempt < MAX_DUPLICATE_NAME_ATTEMPTS; attempt += 1) {
      const candidate = attempt === 0 ? `${source.name}_copy` : `${source.name}_copy_${attempt + 1}`;
      const exists = await this.prisma.whatsAppTemplate.findUnique({
        where: {
          organizationId_companyId_name_language: {
            organizationId,
            companyId,
            name: candidate,
            language: source.language,
          },
        },
      });
      if (!exists) {
        name = candidate;
        break;
      }
    }
    if (!name) {
      throw new ConflictException('Too many copies of this template already exist — rename one before duplicating again.');
    }

    const row = await this.prisma.whatsAppTemplate.create({
      data: {
        organizationId,
        companyId,
        connectionId: source.connectionId,
        name,
        language: source.language,
        category: source.category,
        status: 'DRAFT',
        components: source.components as Prisma.InputJsonValue,
        createdByUserId,
        lastSyncedAt: new Date(),
      },
    });
    return this.toSummary(row);
  }

  /**
   * Deletes a template — from Meta first when it has ever been submitted
   * (i.e. has a metaTemplateId), then the local row, so a Meta-side failure
   * never leaves the local record silently gone while Meta still has it. A
   * DRAFT that was never submitted has nothing on Meta to touch and is
   * deleted locally only. The existing messages/campaigns foreign-key
   * protection (P2003 → 409) still applies to the local delete either way.
   */
  public async deleteTemplate(
    organizationId: string,
    companyId: string,
    templateId: string,
  ): Promise<DeleteTemplateResult> {
    const template = await this.requireTemplate(organizationId, companyId, templateId);

    if (NON_DELETABLE_STATUSES.includes(template.status)) {
      throw new ConflictException(
        `Template "${template.name}" is ${template.status} and cannot be deleted right now — try again shortly.`,
      );
    }

    if (template.metaTemplateId) {
      const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
        organizationId,
        companyId,
      );
      if (!connection.wabaId) {
        throw new ConflictException('No WhatsApp Business Account is linked to this connection yet.');
      }

      try {
        await this.metaClient.deleteTemplate(connection.wabaId, accessToken, {
          name: template.name,
          templateId: template.metaTemplateId,
        });
      } catch (error) {
        const alreadyDeletedOnMeta =
          error instanceof MetaApiError && error.errorSubcode === META_TEMPLATE_ALREADY_DELETED_SUBCODE;
        if (!alreadyDeletedOnMeta) {
          const message =
            error instanceof MetaApiError ? error.message : 'Unable to delete this template from Meta.';
          throw new ConflictException(message);
        }
        // Meta already has no record of this template (deleted elsewhere,
        // e.g. directly in Meta Business Manager) — finishing the local
        // delete converges us to the same end state the caller asked for,
        // rather than leaving an orphaned row stuck forever.
      }
    }

    await this.deleteLocalRow(template.id);

    return {
      name: template.name,
      language: template.language,
      metaTemplateId: template.metaTemplateId,
      deletedFrom: template.metaTemplateId ? 'meta_and_local' : 'local',
    };
  }

  private async deleteLocalRow(id: string): Promise<void> {
    try {
      await this.prisma.whatsAppTemplate.delete({ where: { id } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ConflictException('This template is in use and cannot be deleted.');
      }
      throw error;
    }
  }

  public async sendTemplate(params: SendTemplateParams): Promise<MessageSummary> {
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
      });
      if (existing) return this.toMessageSummary(existing, input.templateName);
    }

    const template = await this.prisma.whatsAppTemplate.findUnique({
      where: {
        organizationId_companyId_name_language: {
          organizationId,
          companyId,
          name: input.templateName,
          language: input.language,
        },
      },
    });
    if (!template) {
      throw new NotFoundException('Unknown template for this workspace — sync templates first.');
    }
    if (template.status !== 'APPROVED') {
      throw new ConflictException(
        `Template "${template.name}" is ${template.status}, not APPROVED — it cannot be sent.`,
      );
    }

    const requiredBodyParams = countBodyPlaceholders(template.components);
    const suppliedBodyParams = input.bodyParameters?.length ?? 0;
    if (suppliedBodyParams !== requiredBodyParams) {
      throw new ConflictException(
        `Template "${template.name}" needs ${requiredBodyParams} body parameter(s); received ${suppliedBodyParams}.`,
      );
    }

    const { connection, accessToken } = await this.connectionService.getConnectionWithDecryptedToken(
      organizationId,
      companyId,
    );
    if (!connection.phoneNumberId) {
      throw new ConflictException('No phone number is linked to this connection yet.');
    }

    const toWaId = input.to.replace(/^\+/, '');

    // `contactName` only ever names a brand-new contact — an existing
    // contact's name is never silently overwritten by a send. Templating an
    // existing recipient costs no quota even when the workspace is over its
    // limit; a brand-new recipient needs a free contact slot on the plan.
    // The public /v1 template endpoint delegates here, so it inherits this.
    const contact = await this.contactQuota.findOrCreateContact({
      organizationId,
      companyId,
      waId: toWaId,
      displayName: input.contactName ?? null,
      createdByUserId,
    });
    const conversation = await this.prisma.conversation.upsert({
      where: { organizationId_companyId_contactId: { organizationId, companyId, contactId: contact.id } },
      update: { archivedAt: null, archivedByUserId: null },
      create: { organizationId, companyId, connectionId: connection.id, contactId: contact.id },
    });

    // Reserved after template/parameter/connection/contact-quota validation,
    // so a rejected send never consumes monthly allowance. The public /v1
    // template endpoint delegates here and inherits this.
    await this.outboundQuota.reserve(organizationId, companyId);

    // Outbox row first, status PENDING — if the Meta call then fails or the
    // process crashes, the row remains a reconcilable fact instead of an
    // ambiguous "did it send?" gap.
    let message = await this.prisma.message.create({
      data: {
        organizationId,
        companyId,
        conversationId: conversation.id,
        contactId: contact.id,
        templateId: template.id,
        createdByUserId,
        direction: 'OUTBOUND',
        type: 'TEMPLATE',
        status: 'PENDING',
        source,
        body: renderTemplatePreview(template.name, input),
        clientRequestId: input.clientRequestId ?? randomUUID(),
      },
    });

    try {
      const result = await this.metaClient.sendTemplateMessage(connection.phoneNumberId, accessToken, {
        to: toWaId,
        templateName: input.templateName,
        language: input.language,
        components: buildSendComponents(input),
      });
      message = await this.outboundEvents.updateMessageAndEmit('message.sent', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'SENT', metaMessageId: result.metaMessageId, sentAt: new Date() },
        }),
      );
      const now = new Date();
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: now },
      });
      await this.prisma.contact.update({
        where: { id: contact.id },
        data: { lastMessageAt: now, lastContactedAt: now },
      });
    } catch (error) {
      const safeMessage =
        error instanceof MetaApiError ? error.message : 'Meta rejected this message.';
      message = await this.outboundEvents.updateMessageAndEmit('message.failed', (tx) =>
        tx.message.update({
          where: { id: message.id },
          data: { status: 'FAILED', failedAt: new Date(), safeErrorMessage: safeMessage.slice(0, 300) },
        }),
      );
      throw metaSendFailure(error, safeMessage);
    }

    return this.toMessageSummary(message, template.name);
  }

  private async requireTemplate(
    organizationId: string,
    companyId: string,
    templateId: string,
  ): Promise<WhatsAppTemplate> {
    const row = await this.prisma.whatsAppTemplate.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: templateId } },
    });
    if (!row) {
      throw new NotFoundException('Template not found.');
    }
    return row;
  }

  private toSummary(row: WhatsAppTemplate): TemplateSummary {
    return {
      id: row.id,
      connectionId: row.connectionId,
      metaTemplateId: row.metaTemplateId,
      name: row.name,
      language: row.language,
      category: row.category,
      status: row.status,
      components: row.components,
      statusReason: row.statusReason,
      lastSyncedAt: row.lastSyncedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    };
  }

  private toMessageSummary(message: Message, templateName: string | null = null): MessageSummary {
    return {
      id: message.id,
      conversationId: message.conversationId,
      direction: message.direction,
      type: message.type,
      status: message.status,
      body: message.body,
      templateName,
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
