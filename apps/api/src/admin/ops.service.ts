import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CampaignQueueService } from '../campaigns/campaign-queue.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { WebhookQueueService } from '../webhooks/webhook-queue.service';
import { OutboundWebhookQueueService } from '../outbound-webhooks/outbound-webhook-queue.service';

/** Bounded so an operational query can never become a denial of service. */
const MAX_ROWS = 100;

export interface FailedJobSummary {
  id: string;
  name: string;
  queue: string;
  attemptsMade: number;
  /** Truncated, never the raw stack. */
  failedReason: string | null;
  failedAt: string | null;
  /** Identifiers only — never the whole payload. */
  campaignId: string | null;
}

export interface DeadLetterOverview {
  queues: Array<{
    queue: string;
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
  }>;
  failedJobs: FailedJobSummary[];
  webhookEvents: {
    failed: number;
    abandoned: number;
    oldestFailedAt: string | null;
  };
  /** Platform-wide counts only — never tenant payloads or destination URLs. */
  outboundWebhookDeliveries: {
    retrying: number;
    failed: number;
  };
}

export interface WebhookEventSummary {
  id: string;
  status: string;
  attemptCount: number;
  /** Truncated safe message — never the payload. */
  safeErrorMessage: string | null;
  receivedAt: string;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  organizationId: string | null;
  companyId: string | null;
  metaPhoneNumberId: string | null;
}

/**
 * Operational visibility over things that ultimately failed (Phase 3, item 5).
 *
 * Phase 2 made failures *recoverable* (bounded retries, recovery sweep,
 * webhook replay). This makes the residue *visible*: jobs that exhausted their
 * retries and webhook events that reached ABANDONED are otherwise only
 * discoverable by reading container logs or querying Postgres by hand.
 *
 * ## Deliberately not a UI
 * A full admin console is far more surface than this needs. These are
 * SUPER_ADMIN-only JSON endpoints — enough to answer "what failed, why, and
 * can I safely replay it?" without building screens.
 *
 * ## Data exposure
 * Webhook payloads contain customer message content, so they are **never**
 * returned. Only identifiers, counters, timestamps and the already-truncated
 * `safeErrorMessage` are exposed.
 */
@Injectable()
export class OpsService {
  private readonly logger = new Logger(OpsService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly campaignQueueService: CampaignQueueService,
    private readonly webhooksService: WebhooksService,
    private readonly webhookQueueService: WebhookQueueService,
    private readonly outboundWebhookQueueService: OutboundWebhookQueueService,
  ) {}

  public async getDeadLetterOverview(): Promise<DeadLetterOverview> {
    const queues = await this.campaignQueueService.getQueueCounts();
    const webhookQueue = await this.webhookQueueService.getQueueCounts();
    if (webhookQueue) queues.push(webhookQueue);
    const outboundWebhookQueue = await this.outboundWebhookQueueService.getQueueCounts();
    if (outboundWebhookQueue) queues.push(outboundWebhookQueue);
    const [outboundRetrying, outboundFailed] = await Promise.all([
      this.prisma.outboundWebhookDelivery.count({ where: { status: 'RETRYING' } }),
      this.prisma.outboundWebhookDelivery.count({ where: { status: 'FAILED' } }),
    ]);
    const failedJobs = await this.campaignQueueService.getFailedJobs(MAX_ROWS);

    const [failed, abandoned, oldestFailed] = await Promise.all([
      this.prisma.metaWebhookEvent.count({ where: { status: 'FAILED' } }),
      this.prisma.metaWebhookEvent.count({ where: { status: 'ABANDONED' } }),
      this.prisma.metaWebhookEvent.findFirst({
        where: { status: { in: ['FAILED', 'ABANDONED'] } },
        orderBy: { receivedAt: 'asc' },
        select: { receivedAt: true },
      }),
    ]);

    return {
      queues,
      failedJobs,
      webhookEvents: {
        failed,
        abandoned,
        oldestFailedAt: oldestFailed?.receivedAt.toISOString() ?? null,
      },
      outboundWebhookDeliveries: { retrying: outboundRetrying, failed: outboundFailed },
    };
  }

  /**
   * Lists webhook events in a terminal-ish state.
   *
   * Cross-tenant by design — this is a platform-operator view behind
   * SuperAdminGuard, exactly like the rest of /admin. Each row still carries
   * its owning organizationId/companyId so an operator can see which tenant is
   * affected, but no tenant-scoped endpoint anywhere gained access to another
   * tenant's data.
   */
  public async listWebhookEvents(
    status: 'FAILED' | 'ABANDONED',
    limit = 50,
  ): Promise<WebhookEventSummary[]> {
    const rows = await this.prisma.metaWebhookEvent.findMany({
      where: { status },
      orderBy: { receivedAt: 'desc' },
      take: Math.min(limit, MAX_ROWS),
      // Explicit select: `payload` is deliberately excluded. It contains
      // customer message content and must not be surfaced through an
      // operational endpoint.
      select: {
        id: true,
        status: true,
        attemptCount: true,
        safeErrorMessage: true,
        receivedAt: true,
        lastAttemptAt: true,
        nextAttemptAt: true,
        organizationId: true,
        companyId: true,
        metaPhoneNumberId: true,
      },
    });

    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      attemptCount: row.attemptCount,
      safeErrorMessage: row.safeErrorMessage,
      receivedAt: row.receivedAt.toISOString(),
      lastAttemptAt: row.lastAttemptAt?.toISOString() ?? null,
      nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
      organizationId: row.organizationId,
      companyId: row.companyId,
      metaPhoneNumberId: row.metaPhoneNumberId,
    }));
  }

  /**
   * Requeues one ABANDONED webhook event for another processing pass.
   *
   * Resets the attempt budget, makes it a due FAILED event, and enqueues a
   * processing job — it never processes inline. The worker then claims it
   * like any other job; if the enqueue fails, the recovery sweep picks the
   * due event up instead. Safe by construction: processing is idempotent
   * (unique `metaMessageId`, tenant-keyed upserts, forward-only status ranks),
   * so a replay cannot duplicate a message.
   *
   * Only ABANDONED events are eligible — a FAILED event is already scheduled
   * and re-arming it would just race the sweep.
   */
  public async requeueWebhookEvent(eventId: string): Promise<{ id: string; status: string }> {
    const event = await this.prisma.metaWebhookEvent.findUnique({
      where: { id: eventId },
      select: { id: true, status: true },
    });
    if (!event) throw new NotFoundException('Webhook event not found.');
    if (event.status !== 'ABANDONED') {
      throw new NotFoundException(
        `Only ABANDONED events can be requeued; this one is ${event.status}.`,
      );
    }

    // Conditional on still being ABANDONED so two concurrent requeues (or a
    // requeue racing anything else) cannot reset an event that has moved on.
    const reset = await this.prisma.metaWebhookEvent.updateMany({
      where: { id: eventId, status: 'ABANDONED' },
      data: {
        status: 'FAILED',
        attemptCount: 0,
        nextAttemptAt: new Date(),
        safeErrorMessage: null,
        claimedAt: null,
        claimToken: null,
      },
    });
    if (reset.count === 0) {
      throw new NotFoundException('Only ABANDONED events can be requeued; this one changed state.');
    }

    // Schedules processing; never runs it here. If the enqueue fails the
    // event is already a due FAILED event, which the recovery sweep enqueues.
    const enqueued = await this.webhookQueueService.enqueue(eventId);
    this.logger.warn(
      `Webhook event ${eventId} manually requeued by an operator (enqueued=${enqueued}).`,
    );
    return { id: eventId, status: 'FAILED' };
  }

  /**
   * Runs the webhook recovery sweep on demand rather than waiting for the
   * timer. Enqueues processing jobs only; the worker processes them.
   */
  public async replayWebhooksNow() {
    return this.webhooksService.enqueueRecoverableEvents();
  }

  /**
   * Retries one failed BullMQ job. A campaign tick is idempotent (it claims
   * only what is still unsent), so retrying one cannot double-send.
   */
  public async retryFailedJob(jobId: string): Promise<{ jobId: string; retried: boolean }> {
    const retried = await this.campaignQueueService.retryFailedJob(jobId);
    if (!retried) throw new NotFoundException('Failed job not found.');
    this.logger.warn(`Failed job ${jobId} manually retried by an operator.`);
    return { jobId, retried };
  }
}
