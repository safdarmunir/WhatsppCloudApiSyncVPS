import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { Message, MessageStatus, Prisma } from '@cloudvision/database';
import {
  OUTBOUND_WEBHOOK_ENVELOPE_VERSION,
  type OutboundWebhookEnvelope,
  type OutboundWebhookEventType,
} from '@cloudvision/shared';
import { loadWorkspaceEntitlements, webhooksDenial } from '../entitlements/plan-entitlements';
import { PrismaService } from '../prisma/prisma.service';
import { OutboundWebhookQueueService } from './outbound-webhook-queue.service';

export interface StageEventInput {
  organizationId: string;
  companyId: string;
  type: string;
  /**
   * Unique per company. Emitting the same key again (a Meta retry, a replayed
   * webhook, two racing status updates) is a no-op.
   */
  idempotencyKey: string;
  /** Built only if at least one subscription will receive the event. */
  data: () => Promise<Record<string, unknown>>;
  /**
   * Restrict delivery to these subscriptions regardless of their event list
   * (the test webhook). Omitted: every active subscription to `type`.
   */
  subscriptionIds?: string[];
}

export interface StagedEvent {
  eventId: string | null;
  deliveryIds: string[];
}

const NOTHING_STAGED: StagedEvent = { eventId: null, deliveryIds: [] };

/** The event emitted when a message reaches each status, if any. */
export const MESSAGE_EVENT_FOR_STATUS: Partial<Record<MessageStatus, OutboundWebhookEventType>> = {
  SENT: 'message.sent',
  DELIVERED: 'message.delivered',
  READ: 'message.read',
  FAILED: 'message.failed',
};

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

/**
 * Creates outbound webhook events and their deliveries — the transactional
 * outbox for tenant webhooks.
 *
 * Events are staged inside the same database transaction as the state change
 * they describe, so an event exists if and only if that change committed.
 * Delivery jobs are enqueued only after commit (dispatch), and nothing here
 * ever makes an HTTP request: the Meta webhook request or user API call that
 * caused the event is never slowed down by, or dependent on, a customer
 * endpoint. A lost enqueue is recovered by the delivery sweep.
 */
@Injectable()
export class OutboundWebhookEventsService {
  private readonly logger = new Logger(OutboundWebhookEventsService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly queue: OutboundWebhookQueueService,
  ) {}

  /**
   * Stages one event and a PENDING delivery per receiving subscription, inside
   * the caller's transaction. Returns the delivery ids to dispatch() after
   * that transaction commits.
   *
   * No subscriber means no rows at all, so a company without webhooks pays
   * one indexed lookup per message event and stores nothing.
   *
   * Uses INSERT ... ON CONFLICT DO NOTHING (skipDuplicates) rather than
   * catching a unique violation: in PostgreSQL a failed statement aborts the
   * surrounding transaction, which here would roll back the inbound message
   * or status change itself.
   */
  public async stage(tx: Prisma.TransactionClient, input: StageEventInput): Promise<StagedEvent> {
    const { organizationId, companyId } = input;
    const active = await tx.outboundWebhookSubscription.findMany({
      where: { organizationId, companyId, isActive: true, deletedAt: null },
      select: { id: true, subscribedEvents: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const matches = (subscription: { id: string; subscribedEvents: string[] }) =>
      input.subscriptionIds ? input.subscriptionIds.includes(subscription.id) : subscription.subscribedEvents.includes(input.type);
    if (!active.some(matches)) return NOTHING_STAGED;

    // Plan enforcement, read in the same transaction. A workspace whose plan
    // does not (or no longer) include webhooks gets no events at all — they
    // are not queued up for a later upgrade. After a downgrade to a smaller
    // subscription limit, only the oldest `subscriptionLimit` active
    // subscriptions keep receiving events; the rest keep their configuration.
    const entitlements = await loadWorkspaceEntitlements(tx, organizationId, companyId);
    if (webhooksDenial(entitlements)) return NOTHING_STAGED;
    const subscriptions = active.slice(0, entitlements.webhooks.subscriptionLimit).filter(matches);
    if (subscriptions.length === 0) return NOTHING_STAGED;

    const eventId = randomUUID();
    const createdAt = new Date();
    const envelope: OutboundWebhookEnvelope = {
      version: OUTBOUND_WEBHOOK_ENVELOPE_VERSION,
      id: eventId,
      type: input.type,
      createdAt: createdAt.toISOString(),
      data: await input.data(),
    };

    const inserted = await tx.outboundWebhookEvent.createMany({
      data: [
        {
          id: eventId,
          organizationId,
          companyId,
          eventType: input.type,
          idempotencyKey: input.idempotencyKey,
          // Serialized exactly once: every attempt sends these bytes.
          body: JSON.stringify(envelope),
          createdAt,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 0) return NOTHING_STAGED;

    const deliveries = subscriptions.map((subscription) => ({
      id: randomUUID(),
      organizationId,
      companyId,
      eventId,
      subscriptionId: subscription.id,
      status: 'PENDING' as const,
      nextAttemptAt: createdAt,
    }));
    await tx.outboundWebhookDelivery.createMany({ data: deliveries, skipDuplicates: true });
    return { eventId, deliveryIds: deliveries.map((delivery) => delivery.id) };
  }

  /** Stages a message.* event for a message row written in this transaction. */
  public stageMessageEvent(
    tx: Prisma.TransactionClient,
    type: OutboundWebhookEventType,
    message: Message,
  ): Promise<StagedEvent> {
    return this.stage(tx, {
      organizationId: message.organizationId,
      companyId: message.companyId,
      type,
      idempotencyKey: `${type}:${message.id}`,
      data: async () => this.buildMessageData(tx, message),
    });
  }

  /** Enqueues staged deliveries. Call only after the staging transaction committed. Never throws. */
  public async dispatch(deliveryIds: readonly string[]): Promise<void> {
    for (const deliveryId of deliveryIds) {
      if (!(await this.queue.enqueue(deliveryId))) {
        // Redis is likely down; the sweep picks up every remaining delivery.
        this.logger.warn(`Stopped enqueueing ${deliveryIds.length} outbound webhook deliveries early; the sweep will recover them.`);
        return;
      }
    }
  }

  /**
   * Applies a message update and stages its event atomically, then
   * dispatches. The common shape for "a send succeeded/failed".
   */
  public async updateMessageAndEmit(
    type: OutboundWebhookEventType,
    update: (tx: Prisma.TransactionClient) => Promise<Message>,
  ): Promise<Message> {
    const { message, staged } = await this.prisma.$transaction(async (tx) => {
      const updated = await update(tx);
      return { message: updated, staged: await this.stageMessageEvent(tx, type, updated) };
    });
    await this.dispatch(staged.deliveryIds);
    return message;
  }

  /**
   * Business fields only — never tokens, internal claim/lease columns, the
   * creating user or anything outside the message's own tenant.
   */
  private async buildMessageData(tx: Prisma.TransactionClient, message: Message): Promise<Record<string, unknown>> {
    const contact = await tx.contact.findUnique({
      where: {
        organizationId_companyId_id: {
          organizationId: message.organizationId,
          companyId: message.companyId,
          id: message.contactId,
        },
      },
      select: { id: true, waId: true, displayName: true },
    });
    return {
      organizationId: message.organizationId,
      companyId: message.companyId,
      message: {
        id: message.id,
        providerMessageId: message.metaMessageId,
        conversationId: message.conversationId,
        direction: message.direction,
        type: message.type,
        status: message.status,
        text: message.body,
        caption: message.caption,
        media: message.mediaId
          ? { id: message.mediaId, mimeType: message.mimeType, filename: message.filename }
          : null,
        templateId: message.templateId,
        errorMessage: message.status === 'FAILED' ? message.safeErrorMessage : null,
        createdAt: iso(message.createdAt),
        sentAt: iso(message.sentAt),
        deliveredAt: iso(message.deliveredAt),
        readAt: iso(message.readAt),
        failedAt: iso(message.failedAt),
        contact: contact
          ? {
              id: contact.id,
              // wa_id is the phone number's digits without "+".
              waId: contact.waId,
              phone: `+${contact.waId}`,
              displayName: contact.displayName,
            }
          : null,
      },
    };
  }
}
