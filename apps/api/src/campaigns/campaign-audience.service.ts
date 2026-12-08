import { Injectable } from '@nestjs/common';
import type { Contact } from '@cloudvision/database';
import type { CampaignAudiencePreview, CampaignAudienceSampleContact, CampaignChannel } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { GroupsService } from '../contacts/groups.service';

/** Bounded sample size for the audience preview's eligible/excluded contact lists — not the full audience. */
const SAMPLE_SIZE = 5;

function toSampleContact(contact: Contact, channel: CampaignChannel, excluded: boolean): CampaignAudienceSampleContact {
  const destination = channel === 'WHATSAPP' ? contact.waId : contact.email;
  let exclusionReason: string | null = null;
  if (excluded) {
    if (channel === 'WHATSAPP') {
      exclusionReason = 'Opted out of WhatsApp messages';
    } else if (!contact.email) {
      exclusionReason = 'No email address on file';
    } else {
      exclusionReason = 'Opted out of email';
    }
  }
  return { id: contact.id, displayName: contact.displayName, destination, excluded, exclusionReason };
}

/**
 * The one place that decides "which contacts in this group are reachable on
 * this channel" — used identically by the wizard's Preview step (counts
 * only) and by CampaignsService.scheduleOrSend (the same filter,
 * materialized into real rows), so the two can never drift. Counts reuse
 * GroupsService.getCampaignEligibility unchanged; the materialized list
 * applies the exact same predicate as a Prisma query.
 */
@Injectable()
export class CampaignAudienceService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly groupsService: GroupsService,
  ) {}

  public async preview(
    organizationId: string,
    companyId: string,
    groupId: string,
    channel: CampaignChannel,
  ): Promise<CampaignAudiencePreview> {
    const eligibility = await this.groupsService.getCampaignEligibility(organizationId, companyId, groupId);
    const channelCounts = channel === 'WHATSAPP' ? eligibility.whatsapp : eligibility.email;
    const groupFilter = { groups: { some: { organizationId, companyId, groupId } } };

    const [sampleEligible, sampleExcluded] = await Promise.all([
      this.prisma.contact.findMany({
        where:
          channel === 'WHATSAPP'
            ? { organizationId, companyId, ...groupFilter, whatsappOptedOutAt: null }
            : { organizationId, companyId, ...groupFilter, email: { not: null }, emailOptedOutAt: null },
        orderBy: { createdAt: 'desc' },
        take: SAMPLE_SIZE,
      }),
      this.prisma.contact.findMany({
        where:
          channel === 'WHATSAPP'
            ? { organizationId, companyId, ...groupFilter, whatsappOptedOutAt: { not: null } }
            : { organizationId, companyId, ...groupFilter, OR: [{ email: null }, { emailOptedOutAt: { not: null } }] },
        orderBy: { createdAt: 'desc' },
        take: SAMPLE_SIZE,
      }),
    ]);

    return {
      groupId: eligibility.groupId,
      groupName: eligibility.groupName,
      totalContacts: eligibility.totalContacts,
      eligibleRecipients: channelCounts.eligible,
      excludedRecipients: channelCounts.excluded,
      sampleEligible: sampleEligible.map((contact) => toSampleContact(contact, channel, false)),
      sampleExcluded: sampleExcluded.map((contact) => toSampleContact(contact, channel, true)),
    };
  }

  /**
   * Materializes the actual recipient list — same predicate `preview()`'s
   * counts are built from (waId always present for WhatsApp; email present
   * and not opted out for Email), so `eligibleRecipients` from the preview
   * step and `recipients.length` here are always the same number for the
   * same group+channel.
   */
  public async resolveRecipients(
    organizationId: string,
    companyId: string,
    groupId: string,
    channel: CampaignChannel,
  ): Promise<Contact[]> {
    const groupFilter = { groups: { some: { organizationId, companyId, groupId } } };
    return this.prisma.contact.findMany({
      where:
        channel === 'WHATSAPP'
          ? { organizationId, companyId, ...groupFilter, whatsappOptedOutAt: null }
          : { organizationId, companyId, ...groupFilter, email: { not: null }, emailOptedOutAt: null },
    });
  }
}
