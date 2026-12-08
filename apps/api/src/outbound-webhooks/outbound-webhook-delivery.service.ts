import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import { OUTBOUND_WEBHOOK_HEADERS, signOutboundWebhook } from '@cloudvision/shared';
import {
  ENTITLEMENT_DENIAL_MESSAGES,
  loadWorkspaceEntitlements,
  webhooksDenial,
} from '../entitlements/plan-entitlements';
import { PrismaService } from '../prisma/prisma.service';
import { OutboundWebhookQueueService } from './outbound-webhook-queue.service';
import { OutboundWebhookSecretCipher } from './outbound-webhook-secret-cipher';
import {
  checkWebhookDestination,
  OUTBOUND_WEBHOOK_DESTINATION_POLICY,
  sendWebhookRequest,
  WebhookDestinationError,
  WebhookRequestError,
  type WebhookDestinationPolicy,
} from './webhook-destination';

/** Total attempts per delivery: the first plus four retries. */
export const OUTBOUND_WEBHOOK_MAX_ATTEMPTS = 5;

/** Delay before the next attempt, indexed by attempts made so far - 1: 1m, 5m, 30m, 2h. */
export const OUTBOUND_WEBHOOK_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;

/** Whole-request bound: connect, response headers and body preview. */
export const OUTBOUND_WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * How long a PROCESSING claim is honoured before it is presumed crashed.
 * Comfortably above the request timeout plus decrypt/DNS/database work.
 */
export const OUTBOUND_WEBHOOK_LEASE_MS = 2 * 60_000;

const RESPONSE_PREVIEW_BYTES = 500;
const SWEEP_BATCH = 500;
const USER_AGENT = 'CloudVision-Webhooks/1.0';

export type DeliveryAttemptOutcome = 'delivered' | 'retrying' | 'failed' | 'cancelled' | 'superseded' | 'skipped';

export interface OutboundWebhookSweepResult {
  enqueued: number;
  exhausted: number;
  enqueueFailed: boolean;
}

interface ClaimedDelivery {
  id: string;
  claimToken: string;
  attemptCount: number;
  organizationId: string;
  companyId: string;
  eventId: string;
  subscriptionId: string;
}

interface AttemptResult {
  kind: 'delivered' | 'retryable' | 'permanent' | 'cancelled';
  responseStatus: number | null;
  responseBodyPreview: string | null;
  error: string | null;
}

/** Retry on timeouts, rate limiting and server errors; everything else non-2xx is permanent. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryDelayMs(attemptsSoFar: number): number {
  const index = Math.min(Math.max(attemptsSoFar, 1), OUTBOUND_WEBHOOK_RETRY_DELAYS_MS.length) - 1;
  return OUTBOUND_WEBHOOK_RETRY_DELAYS_MS[index]!;
}

function safePreview(text: string): string | null {
  // Drop control characters other than tab, newline and carriage return.
  const cleaned = Array.from(text)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    })
    .join('')
    .slice(0, RESPONSE_PREVIEW_BYTES);
  return cleaned.length > 0 ? cleaned : null;
}

/** Deliveries a sweep should enqueue — mirrored by the claim's WHERE clause. */
function claimableWhere(now: Date): Prisma.OutboundWebhookDeliveryWhereInput {
  const leaseCutoff = new Date(now.getTime() - OUTBOUND_WEBHOOK_LEASE_MS);
  return {
    attemptCount: { lt: OUTBOUND_WEBHOOK_MAX_ATTEMPTS },
    OR: [
      { status: { in: ['PENDING', 'RETRYING'] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
      { status: 'PROCESSING', claimedAt: { not: null, lt: leaseCutoff } },
    ],
  };
}

/**
 * Executes outbound webhook deliveries. Called only from the
 * worker-authenticated internal endpoint that apps/worker's
 * `outbound-webhook-delivery` consumer calls, and by the recovery sweep.
 *
 * PostgreSQL owns delivery state and the retry schedule. A job only says
 * "look at delivery X"; what happens is decided by an atomic claim on the
 * row, so duplicate jobs, BullMQ re-deliveries and concurrent workers result
 * in at most one attempt at a time, and every outcome write is fenced by the
 * claim token.
 */
@Injectable()
export class OutboundWebhookDeliveryService {
  private readonly logger = new Logger(OutboundWebhookDeliveryService.name);

  /** Per-request timeout. Only tests change it, to exercise the timeout path quickly. */
  public requestTimeoutMs = OUTBOUND_WEBHOOK_TIMEOUT_MS;

  public constructor(
    private readonly prisma: PrismaService,
    private readonly queue: OutboundWebhookQueueService,
    private readonly cipher: OutboundWebhookSecretCipher,
    @Inject(OUTBOUND_WEBHOOK_DESTINATION_POLICY) private readonly policy: WebhookDestinationPolicy,
  ) {}

  /**
   * Claims and attempts one delivery. Throws only if the claim itself cannot
   * run (database unreachable) — then no attempt was consumed.
   */
  public async attempt(deliveryId: string, now: Date = new Date()): Promise<DeliveryAttemptOutcome> {
    const claim = await this.claim(deliveryId, now);
    if (!claim) return 'skipped';

    let result: AttemptResult;
    try {
      result = await this.execute(claim);
    } catch (error) {
      // Unexpected (e.g. the event row vanished mid-attempt): retryable, so a
      // transient fault never permanently drops an event.
      result = {
        kind: 'retryable',
        responseStatus: null,
        responseBodyPreview: null,
        error: error instanceof Error ? error.message.slice(0, 300) : 'Delivery failed.',
      };
    }
    return this.record(claim, result);
  }

  /**
   * The claim: one conditional UPDATE. Under READ COMMITTED a concurrent
   * claimer blocks on the row, re-evaluates this WHERE against the winner's
   * committed PROCESSING version and matches nothing — so exactly one caller
   * proceeds (same primitive as WebhooksService.claimEvent).
   */
  private async claim(deliveryId: string, now: Date): Promise<ClaimedDelivery | null> {
    const claimToken = randomUUID();
    const leaseCutoff = new Date(now.getTime() - OUTBOUND_WEBHOOK_LEASE_MS);
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        attemptCount: number;
        organizationId: string;
        companyId: string;
        eventId: string;
        subscriptionId: string;
      }>
    >(Prisma.sql`
      UPDATE "outbound_webhook_deliveries" AS d
         SET "status" = 'PROCESSING'::"OutboundWebhookDeliveryStatus",
             "claimed_at" = ${now},
             "claim_token" = ${claimToken}::uuid,
             "attempt_count" = d."attempt_count" + 1,
             "last_attempt_at" = ${now},
             "next_attempt_at" = NULL,
             "updated_at" = ${now}
       WHERE d."id" = ${deliveryId}::uuid
         AND d."attempt_count" < ${OUTBOUND_WEBHOOK_MAX_ATTEMPTS}
         AND (
               (d."status" IN ('PENDING'::"OutboundWebhookDeliveryStatus", 'RETRYING'::"OutboundWebhookDeliveryStatus")
                AND (d."next_attempt_at" IS NULL OR d."next_attempt_at" <= ${now}))
            OR (d."status" = 'PROCESSING'::"OutboundWebhookDeliveryStatus"
                AND d."claimed_at" IS NOT NULL
                AND d."claimed_at" < ${leaseCutoff})
         )
      RETURNING d."id",
                d."attempt_count" AS "attemptCount",
                d."organization_id" AS "organizationId",
                d."company_id" AS "companyId",
                d."event_id" AS "eventId",
                d."subscription_id" AS "subscriptionId"
    `);
    const row = rows[0];
    return row ? { ...row, attemptCount: Number(row.attemptCount), claimToken } : null;
  }

  private async execute(claim: ClaimedDelivery): Promise<AttemptResult> {
    const { organizationId, companyId } = claim;
    // Both lookups are tenant-scoped by the delivery's own composite keys.
    const [subscription, event] = await Promise.all([
      this.prisma.outboundWebhookSubscription.findUnique({
        where: { organizationId_companyId_id: { organizationId, companyId, id: claim.subscriptionId } },
      }),
      this.prisma.outboundWebhookEvent.findUnique({
        where: { organizationId_companyId_id: { organizationId, companyId, id: claim.eventId } },
      }),
    ]);
    if (!event) throw new Error('The event for this delivery could not be loaded.');
    if (!subscription || !subscription.isActive || subscription.deletedAt) {
      return { kind: 'cancelled', responseStatus: null, responseBodyPreview: null, error: 'The subscription is disabled or deleted.' };
    }
    // Re-checked at send time: a delivery staged before a downgrade (or a
    // suspension) is cancelled, not sent. It stays retryable after an upgrade.
    const denial = webhooksDenial(await loadWorkspaceEntitlements(this.prisma, organizationId, companyId));
    if (denial) {
      return { kind: 'cancelled', responseStatus: null, responseBodyPreview: null, error: ENTITLEMENT_DENIAL_MESSAGES[denial] };
    }

    let secret: string;
    try {
      secret = await this.cipher.decrypt(subscription, companyId, subscription.id);
    } catch {
      return { kind: 'permanent', responseStatus: null, responseBodyPreview: null, error: 'The signing secret could not be decrypted.' };
    }

    let destination;
    try {
      // Re-resolved and re-checked on every attempt — a URL that was public
      // when saved may not be now (DNS rebinding, a changed record).
      destination = await checkWebhookDestination(subscription.url, this.policy);
    } catch (error) {
      if (error instanceof WebhookDestinationError) {
        return {
          kind: error.retryable ? 'retryable' : 'permanent',
          responseStatus: null,
          responseBodyPreview: null,
          error: error.message,
        };
      }
      throw error;
    }

    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      [OUTBOUND_WEBHOOK_HEADERS.EVENT_ID]: event.id,
      [OUTBOUND_WEBHOOK_HEADERS.EVENT_TYPE]: event.eventType,
      [OUTBOUND_WEBHOOK_HEADERS.DELIVERY_ID]: claim.id,
      [OUTBOUND_WEBHOOK_HEADERS.TIMESTAMP]: timestamp,
      [OUTBOUND_WEBHOOK_HEADERS.SIGNATURE]: signOutboundWebhook(secret, timestamp, event.body),
    };

    try {
      const response = await sendWebhookRequest({
        destination,
        headers,
        body: event.body,
        timeoutMs: this.requestTimeoutMs,
        maxPreviewBytes: RESPONSE_PREVIEW_BYTES,
      });
      const responseBodyPreview = safePreview(response.bodyPreview);
      if (response.status >= 200 && response.status < 300) {
        return { kind: 'delivered', responseStatus: response.status, responseBodyPreview, error: null };
      }
      if (response.status >= 300 && response.status < 400) {
        return {
          kind: 'permanent',
          responseStatus: response.status,
          responseBodyPreview,
          error: `The endpoint responded with a redirect (${response.status}); redirects are not followed.`,
        };
      }
      return {
        kind: isRetryableStatus(response.status) ? 'retryable' : 'permanent',
        responseStatus: response.status,
        responseBodyPreview,
        error: `The endpoint responded with HTTP ${response.status}.`,
      };
    } catch (error) {
      if (error instanceof WebhookRequestError) {
        return { kind: 'retryable', responseStatus: null, responseBodyPreview: null, error: error.message };
      }
      throw error;
    }
  }

  private async record(claim: ClaimedDelivery, result: AttemptResult): Promise<DeliveryAttemptOutcome> {
    const now = new Date();
    const exhausted = claim.attemptCount >= OUTBOUND_WEBHOOK_MAX_ATTEMPTS;
    let status: 'DELIVERED' | 'RETRYING' | 'FAILED' | 'CANCELLED';
    let outcome: DeliveryAttemptOutcome;
    let error = result.error;
    switch (result.kind) {
      case 'delivered':
        status = 'DELIVERED';
        outcome = 'delivered';
        break;
      case 'cancelled':
        status = 'CANCELLED';
        outcome = 'cancelled';
        break;
      case 'retryable':
        status = exhausted ? 'FAILED' : 'RETRYING';
        outcome = exhausted ? 'failed' : 'retrying';
        if (exhausted) error = `Gave up after ${OUTBOUND_WEBHOOK_MAX_ATTEMPTS} attempts. ${error ?? ''}`.trim();
        break;
      default:
        status = 'FAILED';
        outcome = 'failed';
    }

    const written = await this.prisma.outboundWebhookDelivery.updateMany({
      where: { id: claim.id, status: 'PROCESSING', claimToken: claim.claimToken },
      data: {
        status,
        responseStatus: result.responseStatus,
        responseBodyPreview: result.responseBodyPreview,
        lastError: error ? error.slice(0, 300) : null,
        deliveredAt: status === 'DELIVERED' ? now : null,
        nextAttemptAt: status === 'RETRYING' ? new Date(now.getTime() + retryDelayMs(claim.attemptCount)) : null,
        claimedAt: null,
        claimToken: null,
      },
    });
    if (written.count === 0) {
      this.logger.warn(`Outbound webhook delivery ${claim.id} was re-claimed before this attempt finished; outcome discarded.`);
      return 'superseded';
    }
    if (status === 'FAILED') {
      this.logger.warn(`Outbound webhook delivery ${claim.id} failed permanently (attempt ${claim.attemptCount}): ${error ?? ''}`);
    }
    return outcome;
  }

  /**
   * Recovery sweep: enqueues deliveries that are due (new, due retries) or
   * whose claim holder crashed, and fails stranded deliveries that have no
   * attempts left. Runs no delivery itself. Safe to run concurrently; stops
   * early if Redis is unavailable and loses nothing.
   */
  public async sweep(now: Date = new Date()): Promise<OutboundWebhookSweepResult> {
    const leaseCutoff = new Date(now.getTime() - OUTBOUND_WEBHOOK_LEASE_MS);
    const exhausted = await this.prisma.outboundWebhookDelivery.updateMany({
      where: {
        attemptCount: { gte: OUTBOUND_WEBHOOK_MAX_ATTEMPTS },
        OR: [
          { status: 'PROCESSING', claimedAt: { not: null, lt: leaseCutoff } },
          { status: { in: ['PENDING', 'RETRYING'] } },
        ],
      },
      data: {
        status: 'FAILED',
        lastError: `Did not complete within ${OUTBOUND_WEBHOOK_MAX_ATTEMPTS} attempts.`,
        nextAttemptAt: null,
        claimedAt: null,
        claimToken: null,
      },
    });

    const due = await this.prisma.outboundWebhookDelivery.findMany({
      where: claimableWhere(now),
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_BATCH,
    });

    let enqueued = 0;
    let enqueueFailed = false;
    for (const delivery of due) {
      if (!(await this.queue.enqueue(delivery.id))) {
        enqueueFailed = true;
        break;
      }
      enqueued += 1;
    }
    if (enqueued > 0 || exhausted.count > 0 || enqueueFailed) {
      this.logger.log(
        `Outbound webhook sweep: enqueued=${enqueued} exhausted=${exhausted.count} enqueueFailed=${enqueueFailed}`,
      );
    }
    return { enqueued, exhausted: exhausted.count, enqueueFailed };
  }
}
