import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { OutboundWebhookDelivery, OutboundWebhookSubscription } from '@cloudvision/database';
import {
  generateOutboundWebhookSecret,
  OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
  type CreateOutboundWebhookInput,
  type ListOutboundWebhookDeliveriesQuery,
  type UpdateOutboundWebhookInput,
} from '@cloudvision/shared';
import { entitlementForbidden, loadWorkspaceEntitlements, webhooksDenial } from '../entitlements/plan-entitlements';
import { PrismaService } from '../prisma/prisma.service';
import { OutboundWebhookEventsService } from './outbound-webhook-events.service';
import { OutboundWebhookSecretCipher } from './outbound-webhook-secret-cipher';
import {
  checkWebhookDestination,
  OUTBOUND_WEBHOOK_DESTINATION_POLICY,
  WebhookDestinationError,
  type WebhookDestinationPolicy,
} from './webhook-destination';

export interface TenantScope {
  organizationId: string;
  companyId: string;
}

export interface OutboundWebhookSummary {
  id: string;
  url: string;
  description: string | null;
  events: string[];
  isActive: boolean;
  secretRotatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboundWebhookDeliverySummary {
  id: string;
  subscriptionId: string;
  eventId: string;
  eventType: string;
  status: string;
  attemptCount: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  responseStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

/** Never includes the secret or its ciphertext. */
function toSummary(subscription: OutboundWebhookSubscription): OutboundWebhookSummary {
  return {
    id: subscription.id,
    url: subscription.url,
    description: subscription.description,
    events: subscription.subscribedEvents,
    isActive: subscription.isActive,
    secretRotatedAt: iso(subscription.secretRotatedAt),
    createdAt: subscription.createdAt.toISOString(),
    updatedAt: subscription.updatedAt.toISOString(),
  };
}

function toDeliverySummary(
  delivery: OutboundWebhookDelivery & { event: { eventType: string } },
): OutboundWebhookDeliverySummary {
  return {
    id: delivery.id,
    subscriptionId: delivery.subscriptionId,
    eventId: delivery.eventId,
    eventType: delivery.event.eventType,
    status: delivery.status,
    attemptCount: delivery.attemptCount,
    nextAttemptAt: iso(delivery.nextAttemptAt),
    lastAttemptAt: iso(delivery.lastAttemptAt),
    responseStatus: delivery.responseStatus,
    lastError: delivery.lastError,
    deliveredAt: iso(delivery.deliveredAt),
    createdAt: delivery.createdAt.toISOString(),
  };
}

/**
 * Tenant management of outbound webhook subscriptions and their deliveries.
 * Every query is scoped by the caller's organizationId + companyId, and a row
 * belonging to another tenant is indistinguishable from one that does not
 * exist (404).
 */
@Injectable()
export class OutboundWebhooksService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: OutboundWebhookSecretCipher,
    private readonly events: OutboundWebhookEventsService,
    @Inject(OUTBOUND_WEBHOOK_DESTINATION_POLICY) private readonly policy: WebhookDestinationPolicy,
  ) {}

  /** Returns the plaintext secret exactly once. */
  public async create(
    scope: TenantScope,
    createdByUserId: string,
    input: CreateOutboundWebhookInput,
  ): Promise<{ webhook: OutboundWebhookSummary; secret: string }> {
    const entitlements = await this.assertWebhooksEntitled(scope);
    const configured = await this.prisma.outboundWebhookSubscription.count({
      where: { organizationId: scope.organizationId, companyId: scope.companyId, deletedAt: null },
    });
    if (configured >= entitlements.webhooks.subscriptionLimit) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'webhook_subscription_limit_reached',
        message: `This plan allows up to ${entitlements.webhooks.subscriptionLimit} webhook(s). Delete one or upgrade the plan.`,
      });
    }
    await this.assertDestinationAllowed(input.url);
    const id = randomUUID();
    const secret = generateOutboundWebhookSecret();
    const stored = await this.cipher.encrypt(secret, scope.companyId, id);
    const subscription = await this.prisma.outboundWebhookSubscription.create({
      data: {
        id,
        organizationId: scope.organizationId,
        companyId: scope.companyId,
        url: input.url,
        description: input.description ?? null,
        subscribedEvents: input.events,
        isActive: input.isActive ?? true,
        createdByUserId,
        ...stored,
      },
    });
    return { webhook: toSummary(subscription), secret };
  }

  public async list(scope: TenantScope): Promise<OutboundWebhookSummary[]> {
    const rows = await this.prisma.outboundWebhookSubscription.findMany({
      where: { organizationId: scope.organizationId, companyId: scope.companyId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toSummary);
  }

  public async get(scope: TenantScope, id: string): Promise<OutboundWebhookSummary> {
    return toSummary(await this.requireSubscription(scope, id));
  }

  public async update(scope: TenantScope, id: string, input: UpdateOutboundWebhookInput): Promise<OutboundWebhookSummary> {
    const existing = await this.requireSubscription(scope, id);
    // Disabling, renaming and re-pointing stay possible on any plan so a
    // downgraded workspace can still tidy up; enabling needs the entitlement.
    if (input.isActive === true && !existing.isActive) {
      await this.assertWebhooksEntitled(scope);
    }
    if (input.url !== undefined && input.url !== existing.url) {
      await this.assertDestinationAllowed(input.url);
    }
    const updated = await this.prisma.outboundWebhookSubscription.update({
      where: { id: existing.id },
      data: {
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.events !== undefined ? { subscribedEvents: input.events } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    return toSummary(updated);
  }

  /**
   * Soft delete: the subscription stops receiving anything immediately, its
   * not-yet-attempted deliveries are cancelled, and delivery history stays.
   */
  public async remove(scope: TenantScope, id: string): Promise<void> {
    const existing = await this.requireSubscription(scope, id);
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.outboundWebhookSubscription.update({
        where: { id: existing.id },
        data: { isActive: false, deletedAt: now },
      }),
      this.prisma.outboundWebhookDelivery.updateMany({
        where: {
          organizationId: scope.organizationId,
          companyId: scope.companyId,
          subscriptionId: existing.id,
          status: { in: ['PENDING', 'RETRYING'] },
        },
        data: { status: 'CANCELLED', nextAttemptAt: null, lastError: 'The subscription was deleted.' },
      }),
    ]);
  }

  /** Replaces the secret; every attempt from now on signs with the new one. Returned once. */
  public async rotateSecret(scope: TenantScope, id: string): Promise<{ webhook: OutboundWebhookSummary; secret: string }> {
    const existing = await this.requireSubscription(scope, id);
    const secret = generateOutboundWebhookSecret();
    const stored = await this.cipher.encrypt(secret, scope.companyId, existing.id);
    const updated = await this.prisma.outboundWebhookSubscription.update({
      where: { id: existing.id },
      data: { ...stored, secretRotatedAt: new Date() },
    });
    return { webhook: toSummary(updated), secret };
  }

  /**
   * Sends a `webhook.test` event to this one subscription through the normal
   * pipeline: durable event + delivery, queue, worker, claim, destination
   * check, signing. There is no direct-fetch shortcut.
   */
  public async sendTest(scope: TenantScope, id: string): Promise<{ eventId: string; deliveryId: string }> {
    const subscription = await this.requireSubscription(scope, id);
    await this.assertWebhooksEntitled(scope);
    if (!subscription.isActive) {
      throw new ConflictException('Enable this webhook before sending a test event.');
    }
    const staged = await this.prisma.$transaction((tx) =>
      this.events.stage(tx, {
        organizationId: scope.organizationId,
        companyId: scope.companyId,
        type: OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
        idempotencyKey: `${OUTBOUND_WEBHOOK_TEST_EVENT_TYPE}:${randomUUID()}`,
        subscriptionIds: [subscription.id],
        data: async () => ({
          organizationId: scope.organizationId,
          companyId: scope.companyId,
          webhookId: subscription.id,
          message: 'CloudVision webhook test',
        }),
      }),
    );
    if (!staged.eventId || staged.deliveryIds.length !== 1) {
      throw new ConflictException(
        'The test event could not be created — the webhook may have just been disabled, or it is beyond the plan’s webhook limit.',
      );
    }
    await this.events.dispatch(staged.deliveryIds);
    return { eventId: staged.eventId, deliveryId: staged.deliveryIds[0]! };
  }

  public async listDeliveries(
    scope: TenantScope,
    query: ListOutboundWebhookDeliveriesQuery,
  ): Promise<OutboundWebhookDeliverySummary[]> {
    const rows = await this.prisma.outboundWebhookDelivery.findMany({
      where: {
        organizationId: scope.organizationId,
        companyId: scope.companyId,
        ...(query.subscriptionId ? { subscriptionId: query.subscriptionId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      include: { event: { select: { eventType: true } } },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
    });
    return rows.map(toDeliverySummary);
  }

  public async getDelivery(scope: TenantScope, deliveryId: string) {
    const delivery = await this.prisma.outboundWebhookDelivery.findUnique({
      where: { organizationId_companyId_id: { ...scope, id: deliveryId } },
      include: { event: { select: { eventType: true, body: true } } },
    });
    if (!delivery) throw new NotFoundException('Delivery not found.');
    return {
      ...toDeliverySummary(delivery),
      responseBodyPreview: delivery.responseBodyPreview,
      payload: JSON.parse(delivery.event.body) as unknown,
    };
  }

  /**
   * Re-queues a FAILED or CANCELLED delivery with a fresh attempt budget. The
   * event, its id and its exact body are unchanged, so a consumer that did
   * receive an earlier attempt can still deduplicate it.
   */
  public async retryDelivery(scope: TenantScope, deliveryId: string): Promise<OutboundWebhookDeliverySummary> {
    const delivery = await this.prisma.outboundWebhookDelivery.findUnique({
      where: { organizationId_companyId_id: { ...scope, id: deliveryId } },
      include: { subscription: { select: { isActive: true, deletedAt: true } } },
    });
    if (!delivery) throw new NotFoundException('Delivery not found.');
    await this.assertWebhooksEntitled(scope);
    if (!delivery.subscription.isActive || delivery.subscription.deletedAt) {
      throw new ConflictException('The webhook for this delivery is disabled or deleted.');
    }

    const reset = await this.prisma.outboundWebhookDelivery.updateMany({
      where: { id: delivery.id, status: { in: ['FAILED', 'CANCELLED'] } },
      data: { status: 'PENDING', attemptCount: 0, nextAttemptAt: new Date(), claimedAt: null, claimToken: null },
    });
    if (reset.count === 0) {
      throw new ConflictException('Only failed or cancelled deliveries can be retried.');
    }
    await this.events.dispatch([delivery.id]);

    const updated = await this.prisma.outboundWebhookDelivery.findUniqueOrThrow({
      where: { id: delivery.id },
      include: { event: { select: { eventType: true } } },
    });
    return toDeliverySummary(updated);
  }

  private async requireSubscription(scope: TenantScope, id: string): Promise<OutboundWebhookSubscription> {
    const subscription = await this.prisma.outboundWebhookSubscription.findFirst({
      where: { id, organizationId: scope.organizationId, companyId: scope.companyId, deletedAt: null },
    });
    if (!subscription) throw new NotFoundException('Webhook not found.');
    return subscription;
  }

  private async assertWebhooksEntitled(scope: TenantScope) {
    const entitlements = await loadWorkspaceEntitlements(this.prisma, scope.organizationId, scope.companyId);
    const denial = webhooksDenial(entitlements);
    if (denial) throw entitlementForbidden(denial);
    return entitlements;
  }

  private async assertDestinationAllowed(url: string): Promise<void> {
    try {
      await checkWebhookDestination(url, this.policy);
    } catch (error) {
      if (error instanceof WebhookDestinationError) throw new BadRequestException(error.message);
      throw error;
    }
  }
}
