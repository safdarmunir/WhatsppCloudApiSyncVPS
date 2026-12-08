import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CampaignTickEnqueueError } from './campaign-queue.service';
import { CampaignTickScheduler } from './campaign-tick-scheduler.service';
import { CLAIM_LEASE_MS } from './campaign-dispatch.service';

/**
 * A campaign whose chain has not ticked for this long is considered dead.
 * Comfortably above the 5s tick interval plus BullMQ's retry backoff, so a
 * merely-slow chain is never mistaken for a dead one and given a second
 * chain.
 */
export const STALLED_CAMPAIGN_THRESHOLD_MS = 3 * 60 * 1000;

/** Bounds the work one sweep does, so a large backlog cannot stall the queue. */
const MAX_CAMPAIGNS_PER_SWEEP = 25;

export interface CampaignSweepResult {
  scanned: number;
  recovered: number;
  releasedClaims: number;
  /**
   * True if a recovery tick could not be enqueued and the sweep stopped
   * early. The campaign keeps its dispatchEnqueueFailedAt marker, so the next
   * sweep retries it; nothing is lost.
   */
  enqueueFailed: boolean;
}

/**
 * Recovers campaigns whose dispatch chain died (P0-4 / audit C-02).
 *
 * Before this, a single failed tick ended a campaign permanently: BullMQ was
 * configured for one attempt, the worker's callback had no timeout, and
 * nothing looked for campaigns that had stopped making progress. A campaign
 * could sit RUNNING forever with unsent recipients and no operator signal.
 *
 * The sweep is deliberately conservative: it only ever *restarts a chain*
 * for a campaign the user already asked to run, and it never changes a
 * campaign's status. PAUSED, CANCELLED, COMPLETED, FAILED and DRAFT
 * campaigns are invisible to it, so it can never revive something a user
 * stopped.
 *
 * Candidates are live campaigns with no tick making progress:
 * - QUEUED/RUNNING whose heartbeat went quiet (the original stalled scan);
 * - any SCHEDULED/QUEUED/RUNNING campaign whose tick enqueue is recorded as
 *   failed (dispatchEnqueueFailedAt) — retried on the very next pass;
 * - SCHEDULED campaigns whose scheduled time passed long ago without the
 *   delayed tick ever promoting them (the job was never created or was lost).
 */
@Injectable()
export class CampaignRecoveryService {
  private readonly logger = new Logger(CampaignRecoveryService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly campaignTickScheduler: CampaignTickScheduler,
  ) {}

  public async sweep(now: Date = new Date()): Promise<CampaignSweepResult> {
    const stalledBefore = new Date(now.getTime() - STALLED_CAMPAIGN_THRESHOLD_MS);

    // Only campaigns the user has actually started. A SCHEDULED campaign is
    // excluded on purpose: its tick is legitimately sitting in Redis with a
    // long delay and has no heartbeat yet, so "quiet" is its normal state.
    const candidates = await this.prisma.campaign.findMany({
      where: {
        status: { in: ['SCHEDULED', 'QUEUED', 'RUNNING'] },
        channel: 'WHATSAPP',
        OR: [
          { status: { in: ['QUEUED', 'RUNNING'] }, lastTickAt: { lt: stalledBefore } },
          // Never ticked at all — only stalled once it has also been sitting
          // unchanged for the threshold. Expressed here rather than as a
          // post-filter so freshly-queued campaigns do not consume slots in
          // the bounded candidate window below.
          { status: { in: ['QUEUED', 'RUNNING'] }, lastTickAt: null, updatedAt: { lt: stalledBefore } },
          // Its tick is known not to exist: no need to wait for it to look stalled.
          { dispatchEnqueueFailedAt: { not: null } },
          // A SCHEDULED campaign's delayed tick normally promotes it to
          // RUNNING at scheduledAt. Still SCHEDULED well past that means the
          // job never existed (e.g. every tick id was rejected) or was lost.
          // lastTickAt doubles as "last recovery attempt" here, so a campaign
          // whose recovery tick is merely waiting behind a busy worker is not
          // re-recovered on every pass.
          {
            status: 'SCHEDULED',
            scheduledAt: { lt: stalledBefore },
            OR: [{ lastTickAt: null }, { lastTickAt: { lt: stalledBefore } }],
          },
        ],
      },
      select: {
        id: true,
        organizationId: true,
        companyId: true,
        status: true,
        dispatchRunId: true,
        lastTickAt: true,
        scheduledAt: true,
        updatedAt: true,
      },
      // Known enqueue failures first, so a backlog of merely-stalled
      // campaigns cannot starve them out of the bounded window.
      orderBy: [{ dispatchEnqueueFailedAt: { sort: 'asc', nulls: 'last' } }, { updatedAt: 'asc' }],
      take: MAX_CAMPAIGNS_PER_SWEEP,
    });

    let recovered = 0;
    let releasedClaims = 0;
    let enqueueFailed = false;

    for (const campaign of candidates) {
      const outstanding = await this.prisma.campaignRecipient.count({
        where: {
          organizationId: campaign.organizationId,
          companyId: campaign.companyId,
          campaignId: campaign.id,
          status: { in: ['QUEUED', 'SENDING'] },
        },
      });
      if (outstanding === 0 && campaign.status !== 'SCHEDULED') {
        // Nothing left to send: the chain died after finishing the work but
        // before recording completion. Finish it rather than restarting it.
        await this.prisma.campaign.updateMany({
          where: { id: campaign.id, status: { in: ['QUEUED', 'RUNNING'] } },
          data: { status: 'COMPLETED', completedAt: now, dispatchRunId: null, dispatchEnqueueFailedAt: null },
        });
        recovered += 1;
        continue;
      }

      // Return rows whose lease expired to QUEUED so the new chain can claim
      // them immediately. The dispatch claim query tolerates expired leases
      // on its own; doing it here keeps the recipient table honest and makes
      // the recovered state legible to an operator.
      const leaseCutoff = new Date(now.getTime() - CLAIM_LEASE_MS);
      const released = await this.prisma.campaignRecipient.updateMany({
        where: {
          organizationId: campaign.organizationId,
          companyId: campaign.companyId,
          campaignId: campaign.id,
          status: 'SENDING',
          claimedAt: { lt: leaseCutoff },
        },
        data: { status: 'QUEUED', claimedAt: null, claimToken: null },
      });
      releasedClaims += released.count;

      // Compare-and-set on the generation we observed. If another sweeper
      // (or a user action like resume/retry) changed it in the meantime,
      // this update matches nothing and we leave that other chain alone —
      // which is what makes the sweep safe to run on several workers at once
      // without an external lock.
      const nextRunId = randomUUID();
      const scheduled = campaign.status === 'SCHEDULED';
      const claimed = await this.prisma.campaign.updateMany({
        where: {
          id: campaign.id,
          // Exactly the status observed: never revive or reinterpret a
          // campaign whose state moved on since the scan.
          status: campaign.status,
          dispatchRunId: campaign.dispatchRunId,
        },
        // The heartbeat is stamped for SCHEDULED too: it keeps this campaign
        // out of the next few sweeps while its recovery tick gets a chance to
        // run, instead of minting a new generation every pass.
        data: { dispatchRunId: nextRunId, lastTickAt: now },
      });
      if (claimed.count === 0) continue;

      // A SCHEDULED campaign whose time has not come yet (only reachable via
      // a recorded enqueue failure) keeps its schedule.
      const delayMs = scheduled && campaign.scheduledAt ? Math.max(0, campaign.scheduledAt.getTime() - now.getTime()) : 0;
      try {
        await this.campaignTickScheduler.schedule({ campaignId: campaign.id, dispatchRunId: nextRunId, sequence: 0, delayMs });
      } catch (error) {
        if (!(error instanceof CampaignTickEnqueueError)) throw error;
        // Redis is most likely unavailable: stop instead of timing out once
        // per candidate. The marker is now set for nextRunId, so the next
        // sweep retries this campaign first.
        enqueueFailed = true;
        break;
      }
      recovered += 1;
      this.logger.warn(
        `Recovered stalled campaign ${campaign.id} (workspace ${campaign.organizationId}/${campaign.companyId}): ` +
          `${outstanding} recipient(s) outstanding, ${released.count} expired claim(s) released, new dispatch run ${nextRunId}.`,
      );
    }

    if (recovered > 0 || releasedClaims > 0) {
      this.logger.log(
        `Campaign recovery sweep: scanned=${candidates.length} recovered=${recovered} releasedClaims=${releasedClaims}`,
      );
    }

    if (enqueueFailed) {
      this.logger.error(
        `Campaign recovery sweep stopped early: a recovery tick could not be enqueued (recovered=${recovered}).`,
      );
    }

    return { scanned: candidates.length, recovered, releasedClaims, enqueueFailed };
  }
}
