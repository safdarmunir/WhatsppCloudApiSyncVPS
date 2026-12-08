/**
 * LOCAL DEVELOPMENT / REVIEW ONLY — never referenced by the production seeds
 * (`seed:plans`, `seed:reviewer`, `seed:super-admin`) and never part of a
 * deploy step.
 *
 * Seeds enough team-inbox material to review the real UX:
 *
 *   - tags: VIP, Lead, Follow Up
 *   - saved replies: Business Hours, Thanks, Human Support
 *   - one long conversation (120 messages) so the initial bottom anchor,
 *     upward history paging and "jump to latest" can all be exercised
 *   - one HIGH-priority conversation, one PENDING, one with unread messages
 *   - an internal note on the long conversation
 *
 * Every contact here is fictional. Idempotent: safe to run repeatedly.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config as loadDotenv } from 'dotenv';
import { getPrismaClient } from './client';
import { seedLocalWhatsAppTest } from './seed-local-whatsapp-test';
import { seedPlans } from './seed-plans';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

const TAGS = [
  { name: 'VIP', color: 'primary', description: 'High-value customer.' },
  { name: 'Lead', color: 'success', description: 'Not a customer yet.' },
  { name: 'Follow Up', color: 'warning', description: 'Needs chasing.' },
];

const SAVED_REPLIES = [
  { title: 'Business Hours', shortcut: 'hours', body: 'We are open Monday to Saturday, 9 AM to 6 PM.' },
  { title: 'Thanks', shortcut: 'thanks', body: 'Thank you — is there anything else I can help with?' },
  {
    title: 'Human Support',
    shortcut: 'human',
    body: 'A member of our team will take over this conversation shortly.',
  },
];

/** A believable back-and-forth, long enough to need paging. */
const SCRIPT = [
  'Hi, I saw your laptops online.',
  'Which model are you interested in?',
  'The 14 inch one with 16GB RAM.',
  'That one is in stock in black and silver.',
  'What is the price?',
  'It is 185,000 PKR including delivery.',
  'Do you offer installments?',
  'Yes, on orders above 50,000 PKR.',
  'How long does delivery take?',
  'Three working days to most cities.',
];

export async function seedLocalTeamInbox(): Promise<{ conversations: number; messages: number }> {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error('seedLocalTeamInbox must never run when NODE_ENV=production.');
  }

  const { templateId } = await seedLocalWhatsAppTest();
  await seedPlans();

  const prisma = getPrismaClient();
  const template = await prisma.whatsAppTemplate.findUniqueOrThrow({ where: { id: templateId } });
  const { organizationId, companyId } = template;
  const scope = { organizationId, companyId };

  const connection = await prisma.whatsAppConnection.findFirstOrThrow({ where: scope });
  const owner = await prisma.companyMembership.findFirstOrThrow({ where: { ...scope, status: 'ACTIVE' } });

  // --- tags ---------------------------------------------------------------
  const tagIds: Record<string, string> = {};
  for (const tag of TAGS) {
    const existing = await prisma.contactTag.findFirst({ where: { ...scope, name: tag.name } });
    const row =
      existing ??
      (await prisma.contactTag.create({
        data: { ...scope, name: tag.name, color: tag.color, description: tag.description, createdByUserId: owner.userId },
      }));
    tagIds[tag.name] = row.id;
  }

  // --- saved replies ------------------------------------------------------
  for (const reply of SAVED_REPLIES) {
    const existing = await prisma.savedReply.findFirst({ where: { ...scope, title: reply.title } });
    if (!existing) {
      await prisma.savedReply.create({
        data: { ...scope, title: reply.title, body: reply.body, shortcut: reply.shortcut, createdByUserId: owner.userId },
      });
    }
  }

  // --- conversations ------------------------------------------------------
  // The contact columns CloudVision already has — shown in the CRM panel
  // instead of a generic custom-field system.
  const specs = [
    {
      waId: '923001112233',
      name: 'Ayesha Khan',
      length: 120,
      status: 'OPEN' as const,
      priority: 'HIGH' as const,
      unread: 3,
      tags: ['VIP'],
      companyName: 'Khan Traders',
      city: 'Karachi',
      email: 'ayesha@example.com',
      notes: 'Prefers WhatsApp over email. Buys in bulk twice a year.',
    },
    {
      waId: '923004445566',
      name: 'Bilal Ahmed',
      length: 12,
      status: 'PENDING' as const,
      priority: 'NORMAL' as const,
      unread: 0,
      tags: ['Lead', 'Follow Up'],
      companyName: 'Ahmed Electronics',
      city: 'Lahore',
      email: null,
      notes: null,
    },
    {
      waId: '923007778899',
      name: 'Hina Raza',
      length: 6,
      status: 'OPEN' as const,
      priority: 'NORMAL' as const,
      unread: 2,
      tags: [],
      companyName: null,
      city: 'Islamabad',
      email: null,
      notes: null,
    },
  ];

  let totalMessages = 0;
  let longConversationId: string | null = null;

  for (const spec of specs) {
    const details = {
      displayName: spec.name,
      companyName: spec.companyName,
      city: spec.city,
      email: spec.email,
      notes: spec.notes,
    };
    const found = await prisma.contact.findFirst({ where: { ...scope, waId: spec.waId } });
    const contact = found
      ? await prisma.contact.update({ where: { id: found.id }, data: details })
      : await prisma.contact.create({
          data: { ...scope, waId: spec.waId, ...details, createdByUserId: owner.userId },
        });

    let conversation = await prisma.conversation.findFirst({ where: { ...scope, contactId: contact.id } });
    if (!conversation) {
      conversation = await prisma.conversation.create({
        data: { ...scope, connectionId: connection.id, contactId: contact.id, status: spec.status },
      });
    }
    if (spec.length === 120) longConversationId = conversation.id;

    // Messages are only seeded once; re-running does not pile them up.
    const existingCount = await prisma.message.count({ where: { ...scope, conversationId: conversation.id } });
    if (existingCount === 0) {
      const now = Date.now();
      const rows = Array.from({ length: spec.length }, (_, index) => {
        const inbound = index % 2 === 0;
        // Oldest first, one minute apart, ending a few minutes ago.
        const createdAt = new Date(now - (spec.length - index) * 60_000);
        return {
          ...scope,
          conversationId: conversation!.id,
          contactId: contact.id,
          direction: inbound ? ('INBOUND' as const) : ('OUTBOUND' as const),
          type: 'TEXT' as const,
          status: inbound ? ('RECEIVED' as const) : ('READ' as const),
          body: `${SCRIPT[index % SCRIPT.length]}${index >= SCRIPT.length ? ` (${Math.floor(index / SCRIPT.length) + 1})` : ''}`,
          // Only a human-sent message carries a user; AI and automation do not.
          createdByUserId: inbound ? null : owner.userId,
          clientRequestId: inbound ? null : randomUUID(),
          metaMessageId: `wamid.seed-${conversation!.id.slice(0, 8)}-${index}`,
          createdAt,
          sentAt: inbound ? null : createdAt,
          readAt: inbound ? null : createdAt,
        };
      });
      await prisma.message.createMany({ data: rows });
      totalMessages += rows.length;

      const last = rows[rows.length - 1]!;
      const lastInbound = [...rows].reverse().find((row) => row.direction === 'INBOUND');
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: last.createdAt,
          lastInboundAt: lastInbound?.createdAt ?? null,
          lastOutboundAt: [...rows].reverse().find((row) => row.direction === 'OUTBOUND')?.createdAt ?? null,
          unreadCount: spec.unread,
          status: spec.status,
          priority: spec.priority,
          // Plausible response metrics so the CRM panel has something real.
          firstHumanResponseMs: 42_000,
          lastHumanResponseMs: 61_000,
          lastHumanOutboundAt: [...rows].reverse().find((row) => row.direction === 'OUTBOUND')?.createdAt ?? null,
        },
      });
    } else {
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { status: spec.status, priority: spec.priority, unreadCount: spec.unread },
      });
    }

    for (const tagName of spec.tags) {
      const tagId = tagIds[tagName]!;
      const existing = await prisma.contactTagAssignment.findFirst({ where: { contactId: contact.id, tagId } });
      if (!existing) {
        await prisma.contactTagAssignment.create({
          data: { ...scope, contactId: contact.id, tagId, createdByUserId: owner.userId },
        });
      }
    }
  }

  // --- one internal note --------------------------------------------------
  if (longConversationId) {
    const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: longConversationId } });
    const existing = await prisma.internalNote.findFirst({ where: { ...scope, conversationId: longConversationId } });
    if (!existing) {
      await prisma.internalNote.create({
        data: {
          ...scope,
          conversationId: longConversationId,
          contactId: conversation.contactId,
          authorUserId: owner.userId,
          body: 'Customer asked for a callback tomorrow.',
        },
      });
    }
  }

  return { conversations: specs.length, messages: totalMessages };
}

async function main(): Promise<void> {
  const result = await seedLocalTeamInbox();
  console.warn(
    `Seeded the local team inbox: ${result.conversations} conversations, ${result.messages} messages, ` +
      `${TAGS.length} tags and ${SAVED_REPLIES.length} saved replies — local only.`,
  );
  await getPrismaClient().$disconnect();
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error(error);
    await getPrismaClient().$disconnect();
    process.exit(1);
  });
}
