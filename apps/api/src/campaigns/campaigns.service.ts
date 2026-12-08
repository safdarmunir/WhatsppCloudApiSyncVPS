import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Campaign, Prisma } from '@cloudvision/database';
import type {
  CampaignAudiencePreview,
  CampaignChannel,
  CampaignDetail,
  CampaignListResult,
  CampaignReport,
  CampaignSummary,
  CreateWhatsAppCampaignInput,
  ListCampaignRecipientsQuery,
  ListCampaignsQuery,
  UpdateCampaignInput,
  WhatsAppVariableMapping,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppConnectionService } from '../whatsapp/whatsapp-connection.service';
import { META_GRAPH_CLIENT, MetaApiError, type MetaGraphClient } from '../whatsapp/meta-graph-client';
import { OutboundMessageQuotaService } from '../entitlements/outbound-message-quota.service';
import { CampaignAudienceService } from './campaign-audience.service';
import { CampaignSettingsService } from './campaign-settings.service';
import { CampaignQueueService, CampaignTickEnqueueError } from './campaign-queue.service';
import { CampaignDispatchDeferredException, CampaignTickScheduler } from './campaign-tick-scheduler.service';
import { CLAIM_LEASE_MS } from './campaign-dispatch.service';
import { resolveWhatsAppVariables } from './campaign-message-builder';

type CampaignWithNames = Campaign & { group: { name: string }; template?: { name: string; language: string } | null };

const ACTIVE_MONTHLY_COUNT_STATUSES: Campaign['status'][] = ['SCHEDULED', 'QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED'];

/** Statuses where retrying failed recipients doesn't make sense: nothing has been attempted yet, or the campaign was deliberately stopped. */
const RETRY_BLOCKED_STATUSES: Campaign['status'][] = ['DRAFT', 'SCHEDULED', 'CANCELLED'];

/**
 * Email campaigns were removed — CampaignChannel and Campaign's email-only
 * columns are kept (read-only) so a pre-existing EMAIL campaign never loses
 * data and stays visible in list/detail/report, but every mutating or
 * sending action is blocked here in one place.
 */
function assertWhatsAppChannel(campaign: { channel: CampaignChannel }): void {
  if (campaign.channel !== 'WHATSAPP') {
    throw new ConflictException('Email campaigns are no longer supported. Only WhatsApp campaigns can be created, edited, or sent.');
  }
}

/** Empty-string sentinel from a form field means "clear this field" — trims it back to null. Undefined means "leave untouched." */
function nullableString(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  return value === '' ? null : value;
}

function startOfMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

@Injectable()
export class CampaignsService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly whatsAppConnectionService: WhatsAppConnectionService,
    @Inject(META_GRAPH_CLIENT) private readonly metaClient: MetaGraphClient,
    private readonly audienceService: CampaignAudienceService,
    private readonly settingsService: CampaignSettingsService,
    private readonly campaignQueueService: CampaignQueueService,
    private readonly campaignTickScheduler: CampaignTickScheduler,
    private readonly outboundQuota: OutboundMessageQuotaService,
  ) {}

  public async list(organizationId: string, companyId: string, query: ListCampaignsQuery): Promise<CampaignListResult> {
    const where: Prisma.CampaignWhereInput = {
      organizationId,
      companyId,
      ...(query.channel ? { channel: query.channel } : {}),
      ...(query.status ? { status: query.status } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.campaign.findMany({
        where,
        include: { group: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.campaign.count({ where }),
    ]);

    return {
      campaigns: rows.map((row) => this.toSummary(row)),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  public async createDraft(
    organizationId: string,
    companyId: string,
    createdByUserId: string,
    input: CreateWhatsAppCampaignInput,
  ): Promise<CampaignDetail> {
    await this.requireGroup(organizationId, companyId, input.groupId);
    await this.assertUnderCampaignLimit(organizationId, companyId);

    const row = await this.prisma.campaign.create({
      data: {
        organizationId,
        companyId,
        channel: 'WHATSAPP',
        name: input.name,
        groupId: input.groupId,
        createdByUserId,
      },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });

    return this.toDetail(row);
  }

  public async get(organizationId: string, companyId: string, id: string): Promise<CampaignDetail> {
    const row = await this.requireCampaign(organizationId, companyId, id);
    return this.toDetail(row);
  }

  public async updateDraft(
    organizationId: string,
    companyId: string,
    id: string,
    input: UpdateCampaignInput,
  ): Promise<CampaignDetail> {
    const existing = await this.requireCampaign(organizationId, companyId, id);
    assertWhatsAppChannel(existing);
    if (existing.status !== 'DRAFT') {
      throw new ConflictException('Only a draft campaign can be edited — cancel and recreate a sent/scheduled one.');
    }

    if (input.groupId) {
      await this.requireGroup(organizationId, companyId, input.groupId);
    }
    if (input.connectionId) {
      const connection = await this.whatsAppConnectionService.getConnectionSummary(organizationId, companyId);
      if (!connection || connection.id !== input.connectionId) {
        throw new NotFoundException('WhatsApp connection not found in this workspace.');
      }
    }
    if (input.templateId) {
      const template = await this.prisma.whatsAppTemplate.findUnique({
        where: { organizationId_companyId_id: { organizationId, companyId, id: input.templateId } },
      });
      if (!template) {
        throw new NotFoundException('Template not found in this workspace.');
      }
      if (template.status !== 'APPROVED') {
        throw new ConflictException(`Template "${template.name}" is ${template.status}, not APPROVED — it cannot be used for a campaign.`);
      }
    }
    const data: Prisma.CampaignUpdateInput = {
      ...(input.name !== undefined && { name: input.name }),
      ...(input.groupId !== undefined && { group: { connect: { organizationId_companyId_id: { organizationId, companyId, id: input.groupId } } } }),
      ...(input.connectionId !== undefined && { connection: { connect: { organizationId_companyId_id: { organizationId, companyId, id: input.connectionId } } } }),
      ...(input.templateId !== undefined && { template: { connect: { organizationId_companyId_id: { organizationId, companyId, id: input.templateId } } } }),
      ...(input.headerMediaUrl !== undefined && { headerMediaUrl: nullableString(input.headerMediaUrl) }),
      ...(input.variableMapping !== undefined && { variableMapping: input.variableMapping as unknown as Prisma.InputJsonValue }),
      ...(input.testPhoneNumber !== undefined && { testPhoneNumber: nullableString(input.testPhoneNumber) }),
      ...(input.sendRatePerMinute !== undefined && { sendRatePerMinute: input.sendRatePerMinute }),
      ...(input.scheduledAt !== undefined && { scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null }),
    };

    const row = await this.prisma.campaign.update({
      where: { id: existing.id },
      data,
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });

    return this.toDetail(row);
  }

  public async getAudiencePreview(organizationId: string, companyId: string, id: string): Promise<CampaignAudiencePreview> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    assertWhatsAppChannel(campaign);
    const preview = await this.audienceService.preview(organizationId, companyId, campaign.groupId, campaign.channel);

    await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: { totalRecipients: preview.totalContacts, eligibleRecipients: preview.eligibleRecipients },
    });

    return preview;
  }

  /**
   * Synchronous, direct send — never queued. Disabled server-side (not
   * just in the UI) until a connection/sender genuinely exists, per the
   * "no sending without valid connection/sender" requirement.
   */
  public async sendTest(organizationId: string, companyId: string, id: string): Promise<void> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    assertWhatsAppChannel(campaign);

    if (!campaign.testPhoneNumber) {
      throw new ConflictException('Set a test phone number before sending a test message.');
    }
    if (!campaign.templateId) {
      throw new ConflictException('Select a template before sending a test message.');
    }
    const template = await this.prisma.whatsAppTemplate.findUnique({ where: { id: campaign.templateId } });
    if (!template || template.status !== 'APPROVED') {
      throw new ConflictException('The selected template is not approved.');
    }
    let connection: Awaited<ReturnType<WhatsAppConnectionService['getConnectionWithDecryptedToken']>>;
    try {
      connection = await this.whatsAppConnectionService.getConnectionWithDecryptedToken(organizationId, companyId);
    } catch {
      throw new ConflictException('Connect a WhatsApp Business Account before sending a test message.');
    }
    if (!connection.connection.phoneNumberId) {
      throw new ConflictException('No phone number is linked to this connection yet.');
    }

    const mapping = campaign.variableMapping as unknown as WhatsAppVariableMapping | null;
    const testContact = {
      displayName: 'Test Contact',
      waId: campaign.testPhoneNumber.replace(/^\+/, ''),
      email: null,
      companyName: null,
      city: null,
    };
    const components = resolveWhatsAppVariables(mapping, testContact);

    try {
      await this.metaClient.sendTemplateMessage(connection.connection.phoneNumberId, connection.accessToken, {
        to: testContact.waId,
        templateName: template.name,
        language: template.language,
        components,
      });
    } catch (error) {
      const message = error instanceof MetaApiError ? error.message : 'Meta rejected this test message.';
      throw new ConflictException(message);
    }
  }

  /**
   * Validates channel readiness, enforces plan limits, materializes the
   * real CampaignRecipient rows via the exact same predicate the Preview
   * step used, and either enqueues the first tick now or schedules it for
   * `scheduledAt` (BullMQ's own delayed-job support — no separate cron
   * needed). See scope decisions 1-2 in the Campaigns build plan.
   */
  public async scheduleOrSend(organizationId: string, companyId: string, id: string): Promise<CampaignDetail> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    assertWhatsAppChannel(campaign);
    if (campaign.status !== 'DRAFT') {
      throw new ConflictException('Only a draft campaign can be scheduled or sent.');
    }

    if (!campaign.templateId) {
      throw new ConflictException('Select a template before sending.');
    }
    const template = await this.prisma.whatsAppTemplate.findUnique({ where: { id: campaign.templateId } });
    if (!template || template.status !== 'APPROVED') {
      throw new ConflictException('The selected template is not approved.');
    }
    const connection = await this.whatsAppConnectionService.getConnectionSummary(organizationId, companyId);
    if (!connection) {
      throw new ConflictException('Connect a WhatsApp Business Account before sending this campaign.');
    }

    const [subscription, recipients] = await Promise.all([
      this.prisma.workspaceSubscription.findUnique({
        where: { organizationId_companyId: { organizationId, companyId } },
        include: { plan: true },
      }),
      this.audienceService.resolveRecipients(organizationId, companyId, campaign.groupId, campaign.channel),
    ]);

    if (subscription?.plan) {
      const settings = await this.settingsService.get(organizationId, companyId);
      const effectiveMax = Math.min(
        subscription.plan.maxRecipientsPerCampaign,
        settings.maxRecipientsPerCampaign ?? subscription.plan.maxRecipientsPerCampaign,
      );
      if (recipients.length > effectiveMax) {
        throw new ForbiddenException(
          `This campaign has ${recipients.length} eligible recipients, which exceeds your plan's limit of ${effectiveMax} per campaign.`,
        );
      }

      const monthlyLimit = subscription.plan.monthlyWhatsappCampaignSends;
      const sentThisMonth = await this.prisma.campaign.count({
        where: {
          organizationId,
          companyId,
          channel: campaign.channel,
          status: { in: ACTIVE_MONTHLY_COUNT_STATUSES },
          startedAt: { gte: startOfMonth() },
        },
      });
      if (sentThisMonth >= monthlyLimit) {
        throw new ForbiddenException(
          `Your plan allows ${monthlyLimit} ${campaign.channel.toLowerCase()} campaign send(s) per month — that limit has been reached.`,
        );
      }
    }

    // All-or-nothing admission: the whole campaign's worth of outbound
    // capacity is reserved atomically here, before a single recipient row
    // exists, so a campaign never dispatches a partial run because the
    // monthly allowance ran out mid-flight. It also means a direct send
    // racing this launch cannot steal capacity the campaign was granted —
    // both go through the same conditional UPSERT.
    //
    // The reservation covers every recipient for the rest of the month:
    // dispatch does NOT reserve again, and neither does retryFailed, so a
    // worker retry or an operator retry of a failed recipient reuses the
    // capacity already paid for. Individual Meta failures are not refunded
    // (see OutboundMessageQuotaService.release).
    await this.outboundQuota.reserve(organizationId, companyId, recipients.length);

    await this.prisma.campaignRecipient.createMany({
      data: recipients.map((contact) => ({
        organizationId,
        companyId,
        campaignId: campaign.id,
        contactId: contact.id,
        destination: contact.waId,
      })),
      skipDuplicates: true,
    });

    const now = new Date();
    const scheduledForFuture = campaign.scheduledAt && campaign.scheduledAt.getTime() > now.getTime();
    // A fresh dispatch generation. Any tick still queued from an earlier
    // send/schedule of this campaign carries the old generation and will
    // no-op instead of racing this one (see CampaignDispatchService).
    const dispatchRunId = randomUUID();
    const row = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        status: scheduledForFuture ? 'SCHEDULED' : 'QUEUED',
        totalRecipients: recipients.length,
        eligibleRecipients: recipients.length,
        dispatchRunId,
        lastTickAt: null,
      },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });

    const delayMs = scheduledForFuture ? campaign.scheduledAt!.getTime() - now.getTime() : 0;
    await this.scheduleFirstTick(row, dispatchRunId, delayMs);

    return this.toDetail(row);
  }

  /**
   * Hands the first tick of a freshly started dispatch run to the queue. The
   * database write that started the run has already committed and is kept
   * if this fails — see CampaignTickScheduler — and the caller gets a 503
   * carrying the saved campaign instead of a success.
   */
  private async scheduleFirstTick(row: CampaignWithNames, dispatchRunId: string, delayMs: number): Promise<void> {
    try {
      await this.campaignTickScheduler.schedule({ campaignId: row.id, dispatchRunId, sequence: 0, delayMs });
    } catch (error) {
      if (error instanceof CampaignTickEnqueueError) {
        const saved = await this.prisma.campaign.findUnique({
          where: { id: row.id },
          include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
        });
        throw new CampaignDispatchDeferredException(this.toDetail(saved ?? row));
      }
      throw error;
    }
  }

  public async pause(organizationId: string, companyId: string, id: string): Promise<CampaignDetail> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    if (!['SCHEDULED', 'QUEUED', 'RUNNING'].includes(campaign.status)) {
      throw new ConflictException(`Cannot pause a campaign that is ${campaign.status}.`);
    }
    // Clearing the generation retires the running chain: its next tick sees
    // a status it cannot dispatch from, and even if it somehow raced the
    // status write, its generation no longer matches.
    const row = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: 'PAUSED', pausedAt: new Date(), dispatchRunId: null, dispatchEnqueueFailedAt: null },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });
    await this.releaseClaims(campaign.organizationId, campaign.companyId, campaign.id);
    return this.toDetail(row);
  }

  public async resume(organizationId: string, companyId: string, id: string): Promise<CampaignDetail> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    if (campaign.status !== 'PAUSED') {
      throw new ConflictException('Only a paused campaign can be resumed.');
    }
    // New generation: the chain that was running before the pause (if any of
    // its ticks are still queued) is fenced off and cannot send alongside
    // the chain started here.
    const dispatchRunId = randomUUID();
    const row = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: 'QUEUED', pausedAt: null, dispatchRunId },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });
    await this.scheduleFirstTick(row, dispatchRunId, 0);
    return this.toDetail(row);
  }

  /**
   * The only way to edit a SCHEDULED campaign (updateDraft rejects anything
   * that isn't DRAFT — see above): reverts it to DRAFT so the wizard can
   * reopen it. A SCHEDULED campaign has, by definition, never had a tick
   * processed (that only starts once the delayed BullMQ job fires at
   * scheduledAt), so every materialized CampaignRecipient row is still
   * QUEUED and safe to discard entirely — scheduleOrSend rematerializes a
   * fresh set (reflecting whatever the user changes) the next time this
   * campaign is sent. Any already-enqueued delayed tick job is left alone;
   * like pause/cancel, it simply no-ops when it eventually fires against a
   * non-QUEUED/RUNNING campaign (see CampaignDispatchService).
   */
  public async unschedule(organizationId: string, companyId: string, id: string): Promise<CampaignDetail> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    if (campaign.status !== 'SCHEDULED') {
      throw new ConflictException('Only a scheduled campaign can be unscheduled.');
    }
    await this.prisma.campaignRecipient.deleteMany({
      where: { organizationId, companyId, campaignId: campaign.id },
    });
    // Best-effort removal of the delayed tick this schedule created. Purely
    // housekeeping — correctness comes from clearing the generation below,
    // which makes the job a no-op even if it survives and fires.
    if (campaign.dispatchRunId) {
      await this.campaignQueueService.removePendingTick(campaign.id, campaign.dispatchRunId, 0);
    }
    const row = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        status: 'DRAFT',
        scheduledAt: null,
        totalRecipients: 0,
        eligibleRecipients: 0,
        dispatchRunId: null,
        lastTickAt: null,
        dispatchEnqueueFailedAt: null,
      },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });
    return this.toDetail(row);
  }

  /** Only a DRAFT has never been materialized/sent — CampaignRecipient rows cascade automatically, but a draft never has any. */
  public async deleteDraft(organizationId: string, companyId: string, id: string): Promise<void> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    if (campaign.status !== 'DRAFT') {
      throw new ConflictException('Only a draft campaign can be deleted — cancel a sent/scheduled one instead.');
    }
    await this.prisma.campaign.delete({ where: { id: campaign.id } });
  }

  /**
   * Copies every settable field into a fresh DRAFT — never the recipients,
   * schedule, or lifecycle timestamps, since a duplicate is a new campaign,
   * not a resend. Campaign names carry no uniqueness constraint (unlike
   * WhatsAppTemplate), so no dedup/suffix logic is needed.
   */
  public async duplicate(
    organizationId: string,
    companyId: string,
    id: string,
    createdByUserId: string,
  ): Promise<CampaignDetail> {
    const source = await this.requireCampaign(organizationId, companyId, id);
    assertWhatsAppChannel(source);

    const row = await this.prisma.campaign.create({
      data: {
        organizationId,
        companyId,
        channel: source.channel,
        name: `${source.name} (copy)`,
        groupId: source.groupId,
        connectionId: source.connectionId,
        templateId: source.templateId,
        headerMediaUrl: source.headerMediaUrl,
        ...(source.variableMapping !== null && source.variableMapping !== undefined
          ? { variableMapping: source.variableMapping as Prisma.InputJsonValue }
          : {}),
        testPhoneNumber: source.testPhoneNumber,
        sendRatePerMinute: source.sendRatePerMinute,
        createdByUserId,
      },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });

    return this.toDetail(row);
  }

  /**
   * Resets FAILED recipients back to QUEUED and re-arms the tick pipeline.
   * Required because CampaignDispatchService.processTick ignores any
   * campaign whose status isn't SCHEDULED/QUEUED/RUNNING — a COMPLETED
   * campaign needs its status flipped back, not just its recipient rows
   * reset, or the retried rows would sit QUEUED forever with no tick to
   * pick them up.
   */
  public async retryFailed(organizationId: string, companyId: string, id: string): Promise<CampaignDetail> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    assertWhatsAppChannel(campaign);
    if (RETRY_BLOCKED_STATUSES.includes(campaign.status)) {
      throw new ConflictException(`Cannot retry failed recipients while the campaign is ${campaign.status}.`);
    }

    // attemptCount is reset alongside the status: the claim query refuses a
    // recipient that has exhausted MAX_SEND_ATTEMPTS, so without this an
    // explicit operator retry would silently pick up nothing.
    const { count } = await this.prisma.campaignRecipient.updateMany({
      where: { organizationId, companyId, campaignId: campaign.id, status: 'FAILED' },
      data: {
        status: 'QUEUED',
        failureReason: null,
        failedAt: null,
        attemptCount: 0,
        claimedAt: null,
        claimToken: null,
      },
    });
    if (count === 0) {
      throw new ConflictException('There are no failed recipients to retry.');
    }

    // New generation even when the campaign is already RUNNING: this retires
    // the in-flight chain and replaces it with exactly one new chain, rather
    // than adding a second chain alongside it.
    const dispatchRunId = randomUUID();
    const row = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        status: campaign.status === 'RUNNING' ? 'RUNNING' : 'QUEUED',
        completedAt: null,
        pausedAt: null,
        dispatchRunId,
      },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });
    await this.scheduleFirstTick(row, dispatchRunId, 0);

    return this.toDetail(row);
  }

  public async cancel(organizationId: string, companyId: string, id: string): Promise<CampaignDetail> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);
    if (['COMPLETED', 'CANCELLED'].includes(campaign.status)) {
      throw new ConflictException(`Cannot cancel a campaign that is already ${campaign.status}.`);
    }
    const row = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: 'CANCELLED', cancelledAt: new Date(), dispatchRunId: null, dispatchEnqueueFailedAt: null },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });
    await this.releaseClaims(campaign.organizationId, campaign.companyId, campaign.id);
    return this.toDetail(row);
  }

  public async getReport(
    organizationId: string,
    companyId: string,
    id: string,
    query: ListCampaignRecipientsQuery,
  ): Promise<CampaignReport> {
    const campaign = await this.requireCampaign(organizationId, companyId, id);

    const [grouped, rows, total] = await Promise.all([
      this.prisma.campaignRecipient.groupBy({
        by: ['status'],
        where: { organizationId, companyId, campaignId: id },
        _count: { _all: true },
      }),
      this.prisma.campaignRecipient.findMany({
        where: {
          organizationId,
          companyId,
          campaignId: id,
          ...(query.status ? { status: query.status } : {}),
        },
        include: { contact: { select: { displayName: true } } },
        orderBy: { queuedAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.campaignRecipient.count({
        where: { organizationId, companyId, campaignId: id, ...(query.status ? { status: query.status } : {}) },
      }),
    ]);

    const counts: CampaignReport['counts'] = {};
    for (const group of grouped) {
      counts[group.status] = group._count._all;
    }

    return {
      campaignId: campaign.id,
      campaignName: campaign.name,
      channel: campaign.channel,
      status: campaign.status,
      totalRecipients: campaign.totalRecipients,
      eligibleRecipients: campaign.eligibleRecipients,
      excludedRecipients: Math.max(0, campaign.totalRecipients - campaign.eligibleRecipients),
      counts,
      recipients: {
        items: rows.map((row) => ({
          id: row.id,
          contactId: row.contactId,
          contactName: row.contact.displayName,
          destination: row.destination,
          status: row.status,
          metaMessageId: row.metaMessageId,
          failureReason: row.failureReason,
          queuedAt: row.queuedAt.toISOString(),
          sentAt: row.sentAt?.toISOString() ?? null,
          deliveredAt: row.deliveredAt?.toISOString() ?? null,
          readAt: row.readAt?.toISOString() ?? null,
          openedAt: row.openedAt?.toISOString() ?? null,
          clickedAt: row.clickedAt?.toISOString() ?? null,
          bouncedAt: row.bouncedAt?.toISOString() ?? null,
          failedAt: row.failedAt?.toISOString() ?? null,
          unsubscribedAt: row.unsubscribedAt?.toISOString() ?? null,
        })),
        total,
        page: query.page,
        pageSize: query.pageSize,
      },
    };
  }

  /**
   * Returns rows left behind by a *dead* worker to QUEUED so a later
   * resume/retry picks them up without waiting out the full lease.
   *
   * Critically this only touches claims whose lease has already expired. A
   * live claim belongs to a worker that is still mid-send and about to write
   * its result: releasing it would make that write no-op on the claim-token
   * guard, drop the row back to QUEUED, and cause resume to re-send a message
   * Meta had already accepted. Pausing must never manufacture a duplicate.
   */
  private async releaseClaims(organizationId: string, companyId: string, campaignId: string): Promise<void> {
    await this.prisma.campaignRecipient.updateMany({
      where: {
        organizationId,
        companyId,
        campaignId,
        status: 'SENDING',
        claimedAt: { lt: new Date(Date.now() - CLAIM_LEASE_MS) },
      },
      data: { status: 'QUEUED', claimedAt: null, claimToken: null },
    });
  }

  private async requireCampaign(organizationId: string, companyId: string, id: string): Promise<CampaignWithNames> {
    const row = await this.prisma.campaign.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id } },
      include: { group: { select: { name: true } }, template: { select: { name: true, language: true } } },
    });
    if (!row) {
      throw new NotFoundException('Campaign not found in this workspace.');
    }
    return row;
  }

  private async requireGroup(organizationId: string, companyId: string, groupId: string): Promise<void> {
    const group = await this.prisma.group.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: groupId } },
    });
    if (!group) {
      throw new NotFoundException('Group not found in this workspace.');
    }
  }

  private async assertUnderCampaignLimit(organizationId: string, companyId: string): Promise<void> {
    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
      include: { plan: true },
    });
    if (!subscription?.plan) return;
    const existingCount = await this.prisma.campaign.count({ where: { organizationId, companyId } });
    if (existingCount >= subscription.plan.campaignLimit) {
      throw new ForbiddenException(
        `Your plan allows up to ${subscription.plan.campaignLimit} campaign(s) — upgrade your plan to create more.`,
      );
    }
  }

  private toSummary(row: Campaign & { group: { name: string } }): CampaignSummary {
    return {
      id: row.id,
      channel: row.channel,
      name: row.name,
      status: row.status,
      groupId: row.groupId,
      groupName: row.group.name,
      totalRecipients: row.totalRecipients,
      eligibleRecipients: row.eligibleRecipients,
      createdAt: row.createdAt.toISOString(),
      scheduledAt: row.scheduledAt?.toISOString() ?? null,
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
    };
  }

  private toDetail(row: CampaignWithNames): CampaignDetail {
    return {
      ...this.toSummary(row),
      connectionId: row.connectionId,
      templateId: row.templateId,
      templateName: row.template?.name ?? null,
      templateLanguage: row.template?.language ?? null,
      headerMediaUrl: row.headerMediaUrl,
      variableMapping: row.variableMapping as unknown as WhatsAppVariableMapping | null,
      testPhoneNumber: row.testPhoneNumber,
      emailSenderId: row.emailSenderId,
      fromName: row.fromName,
      fromEmail: row.fromEmail,
      replyTo: row.replyTo,
      subject: row.subject,
      previewText: row.previewText,
      htmlContent: row.htmlContent,
      testRecipientEmail: row.testRecipientEmail,
      sendRatePerMinute: row.sendRatePerMinute,
      createdByUserId: row.createdByUserId,
      pausedAt: row.pausedAt?.toISOString() ?? null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
