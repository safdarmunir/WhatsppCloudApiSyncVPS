import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type Contact, type Conversation } from '@cloudvision/database';
import {
  isCustomerServiceWindowOpen,
  type ContactCampaignHistoryResult,
  type ContactListResult,
  type ContactSummary,
  type CreateContactInput,
  type ListContactsQuery,
  type UpdateContactInput,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { ContactQuotaService } from '../entitlements/contact-quota.service';

type ContactWithConversations = Contact & { conversations: Conversation[] };

export interface CreateContactParams {
  organizationId: string;
  companyId: string;
  createdByUserId: string;
  input: CreateContactInput;
}

export interface UpdateContactParams {
  organizationId: string;
  companyId: string;
  contactId: string;
  input: UpdateContactInput;
}

@Injectable()
export class ContactsService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly contactQuota: ContactQuotaService,
  ) {}

  public async list(
    organizationId: string,
    companyId: string,
    query: ListContactsQuery,
  ): Promise<ContactListResult> {
    const { page, pageSize, groupId } = query;
    const search = query.search?.trim();

    const where: Prisma.ContactWhereInput = {
      organizationId,
      companyId,
      ...(search
        ? {
            OR: [
              { displayName: { contains: search, mode: 'insensitive' } },
              { waId: { contains: search.replace(/\D/g, '') || search } },
            ],
          }
        : {}),
      ...(groupId ? { groups: { some: { organizationId, companyId, groupId } } } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.contact.findMany({
        where,
        include: { conversations: true },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.contact.count({ where }),
    ]);

    return {
      contacts: rows.map((row) => this.toSummary(row)),
      total,
      page,
      pageSize,
    };
  }

  /** Single-contact detail for the Contact Profile page — same shape as a list row. */
  public async get(organizationId: string, companyId: string, contactId: string): Promise<ContactSummary> {
    const row = await this.prisma.contact.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: contactId } },
      include: { conversations: true },
    });
    if (!row) {
      throw new NotFoundException('Contact not found.');
    }
    return this.toSummary(row);
  }

  /**
   * Every CampaignRecipient row this contact was ever targeted by, across
   * all campaigns — the contact-scoped counterpart to
   * CampaignsService.getReport (which is campaign-scoped). Read-only: never
   * touches campaign execution/dispatch.
   */
  public async getCampaignHistory(
    organizationId: string,
    companyId: string,
    contactId: string,
  ): Promise<ContactCampaignHistoryResult> {
    await this.requireContact(organizationId, companyId, contactId);

    const rows = await this.prisma.campaignRecipient.findMany({
      where: { organizationId, companyId, contactId },
      include: { campaign: { select: { name: true, status: true } } },
      orderBy: { queuedAt: 'desc' },
    });

    return {
      items: rows.map((row) => ({
        campaignId: row.campaignId,
        campaignName: row.campaign.name,
        campaignStatus: row.campaign.status,
        recipientStatus: row.status,
        destination: row.destination,
        failureReason: row.failureReason,
        queuedAt: row.queuedAt.toISOString(),
        sentAt: row.sentAt?.toISOString() ?? null,
        deliveredAt: row.deliveredAt?.toISOString() ?? null,
        readAt: row.readAt?.toISOString() ?? null,
        failedAt: row.failedAt?.toISOString() ?? null,
      })),
      total: rows.length,
    };
  }

  /**
   * Consumes one contact slot from the plan (see ContactQuotaService). A
   * duplicate `waId` is still a 409 and never a quota denial — it creates
   * nothing, so it costs nothing, and that stays true for a workspace
   * already at its limit.
   */
  public async create(params: CreateContactParams): Promise<ContactSummary> {
    const { organizationId, companyId, createdByUserId, input } = params;
    const waId = input.waId.replace(/^\+/, '');

    const duplicate = await this.prisma.contact.findUnique({
      where: { organizationId_companyId_waId: { organizationId, companyId, waId } },
      select: { id: true },
    });
    if (duplicate) {
      throw new ConflictException('A contact with this WhatsApp number already exists in this workspace.');
    }

    let row: ContactWithConversations;
    try {
      row = await this.contactQuota.createWithinQuota(organizationId, companyId, 1, (tx) =>
        tx.contact.create({
          data: {
            organizationId,
            companyId,
            waId,
            displayName: input.name,
            email: input.email ?? null,
            pictureUrl: input.picture ?? null,
            companyName: input.company ?? null,
            city: input.city ?? null,
            tags: input.tags ?? [],
            notes: input.notes ?? null,
            createdByUserId,
          },
          include: { conversations: true },
        }),
      );
    } catch (error) {
      // Still reachable: another request (or an inbound webhook) can create
      // this waId between the duplicate check above and the insert.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A contact with this WhatsApp number already exists in this workspace.');
      }
      throw error;
    }

    return this.toSummary(row);
  }

  /**
   * The edit form resubmits every editable field from its current
   * (pre-filled) state, so `undefined` here just means the schema field was
   * never included — every provided key (including an explicit `null`) is
   * written as-is; see updateContactSchema's own doc comment.
   */
  public async update(params: UpdateContactParams): Promise<ContactSummary> {
    const { organizationId, companyId, contactId, input } = params;
    await this.requireContact(organizationId, companyId, contactId);

    const data: Prisma.ContactUpdateInput = {};
    if (input.name !== undefined) data.displayName = input.name;
    if (input.waId !== undefined) data.waId = input.waId.replace(/^\+/, '');
    if (input.email !== undefined) data.email = input.email;
    if (input.picture !== undefined) data.pictureUrl = input.picture;
    if (input.company !== undefined) data.companyName = input.company;
    if (input.city !== undefined) data.city = input.city;
    if (input.tags !== undefined) data.tags = input.tags;
    if (input.notes !== undefined) data.notes = input.notes;

    let row: ContactWithConversations;
    try {
      row = await this.prisma.contact.update({
        where: { organizationId_companyId_id: { organizationId, companyId, id: contactId } },
        data,
        include: { conversations: true },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A contact with this WhatsApp number already exists in this workspace.');
      }
      throw error;
    }

    return this.toSummary(row);
  }

  /**
   * Conversations, Messages, and CampaignRecipients all reference a
   * Contact with onDelete: Restrict (see schema.prisma) — deliberately not
   * cascaded, so deleting a contact with real message/campaign history
   * fails safely (P2003) instead of silently wiping conversation history.
   * A contact that has never been messaged (no Conversation/Message rows)
   * deletes cleanly.
   */
  public async delete(organizationId: string, companyId: string, contactId: string): Promise<void> {
    await this.requireContact(organizationId, companyId, contactId);
    try {
      await this.prisma.contact.delete({
        where: { organizationId_companyId_id: { organizationId, companyId, id: contactId } },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ConflictException(
          'This contact has message or campaign history and cannot be deleted.',
        );
      }
      throw error;
    }
  }

  private async requireContact(organizationId: string, companyId: string, contactId: string): Promise<Contact> {
    const row = await this.prisma.contact.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: contactId } },
    });
    if (!row) {
      throw new NotFoundException('Contact not found.');
    }
    return row;
  }

  private toSummary(row: ContactWithConversations): ContactSummary {
    const conversation = row.conversations[0] ?? null;
    return {
      id: row.id,
      waId: row.waId,
      displayName: row.displayName,
      email: row.email,
      pictureUrl: row.pictureUrl,
      companyName: row.companyName,
      city: row.city,
      tags: row.tags,
      notes: row.notes,
      conversationId: conversation?.id ?? null,
      customerServiceWindowOpen: isCustomerServiceWindowOpen(conversation?.lastInboundAt ?? null),
      lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
      lastContactedAt: row.lastContactedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
