import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import type { CampaignEligibility, CreateGroupInput, GroupSummary } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class GroupsService {
  public constructor(private readonly prisma: PrismaService) {}

  public async list(organizationId: string, companyId: string): Promise<GroupSummary[]> {
    const rows = await this.prisma.group.findMany({
      where: { organizationId, companyId },
      include: { _count: { select: { members: true } } },
      orderBy: { createdAt: 'desc' },
    });

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      contactCount: row._count.members,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  public async create(
    organizationId: string,
    companyId: string,
    createdByUserId: string,
    input: CreateGroupInput,
  ): Promise<GroupSummary> {
    try {
      const row = await this.prisma.group.create({
        data: {
          organizationId,
          companyId,
          name: input.name,
          description: input.description ?? null,
          createdByUserId,
        },
      });
      return { id: row.id, name: row.name, description: row.description, contactCount: 0, createdAt: row.createdAt.toISOString() };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(`A group named "${input.name}" already exists in this workspace.`);
      }
      throw error;
    }
  }

  /**
   * Which contacts in this group are usable for a future WhatsApp vs.
   * Email campaign — computed live, never stored (see rule "CAMPAIGN
   * ELIGIBILITY" in the contact-import build report). `Contact.waId` is
   * required at the schema level, so every contact structurally already has
   * a valid phone number; the only thing that can exclude one from WhatsApp
   * eligibility today is a future opt-out (whatsappOptedOutAt).
   */
  public async getCampaignEligibility(
    organizationId: string,
    companyId: string,
    groupId: string,
  ): Promise<CampaignEligibility> {
    const group = await this.prisma.group.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: groupId } },
    });
    if (!group) {
      throw new NotFoundException('Group not found in this workspace.');
    }

    const groupFilter = { groups: { some: { organizationId, companyId, groupId } } };

    const [totalContacts, whatsappEligible, emailEligible] = await Promise.all([
      this.prisma.contact.count({ where: { organizationId, companyId, ...groupFilter } }),
      this.prisma.contact.count({
        where: { organizationId, companyId, ...groupFilter, whatsappOptedOutAt: null },
      }),
      this.prisma.contact.count({
        where: { organizationId, companyId, ...groupFilter, email: { not: null }, emailOptedOutAt: null },
      }),
    ]);

    return {
      groupId: group.id,
      groupName: group.name,
      totalContacts,
      whatsapp: { eligible: whatsappEligible, excluded: totalContacts - whatsappEligible },
      email: { eligible: emailEligible, excluded: totalContacts - emailEligible },
    };
  }
}
