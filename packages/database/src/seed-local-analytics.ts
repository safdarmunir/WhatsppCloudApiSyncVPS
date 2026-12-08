/**
 * LOCAL DEVELOPMENT / REVIEW ONLY — never referenced by the production seeds
 * (`seed:plans`, `seed:reviewer`, `seed:super-admin`), never part of a
 * deploy step, and never run automatically. Refuses NODE_ENV=production.
 *
 * Seeds five weeks of believable activity into the local reviewer workspace
 * so every Analytics view has something to show:
 *
 *   - 30 fictional contacts ("Demo Customer 01".."30") joining over time
 *   - inbound messages answered by teammates, the AI agent or an automation,
 *     plus some left unanswered — with sent / delivered / read / failed
 *   - two fictional teammates (who cannot sign in) for the per-agent table
 *   - AI generations across outcomes, providers, tokens and latency
 *   - automation runs: completed, failed (with safe errors), cancelled
 *   - three launched campaigns with recipient outcomes (one PAUSED part-way,
 *     so the worker never dispatches it)
 *   - teammate template sends and public API sends (with Idempotency-Key)
 *   - Resolved / Pending status changes recorded in the audit trail
 *
 * Every row is linked exactly the way the real send paths link it (including
 * the stored Message.source each path writes), so the
 * analytics source attribution is exercised, not faked. Deterministic (a
 * seeded generator), and idempotent: a second run is a no-op.
 */
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { config as loadDotenv } from 'dotenv';
import { hashPassword } from '@cloudvision/shared';
import { getPrismaClient } from './client';
import { seedLocalTeamInbox } from './seed-local-team-inbox';
import { seedLocalAiAgent } from './seed-local-ai-agent';
import { seedLocalAutomations } from './seed-local-automations';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

const DEMO_WA_PREFIX = '9239900';
/** Must match seed-local-whatsapp-test.ts — the fixture the local Meta mock serves. */
const LOCAL_MOCK_PHONE_NUMBER_ID = 'local-test-phone';
const LOCAL_MOCK_WABA_ID = 'local-test-waba';
const DAYS = 35;
const MINUTE = 60_000;

/** mulberry32 — small deterministic PRNG so every run seeds the same shape. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const INBOUND_TEXTS = [
  'Hi, is the 14 inch model still available?',
  'What are your delivery charges to Lahore?',
  'Can I pay in installments?',
  'My order has not arrived yet.',
  'Do you have this in silver?',
  'What time do you open tomorrow?',
  'I want to return an item.',
  'Is there a warranty on refurbished units?',
];
const REPLY_TEXTS = [
  'Yes, it is in stock. Shall I reserve one for you?',
  'Delivery is free on orders above 50,000 PKR.',
  'Installments are available on orders above 50,000 PKR.',
  'Let me check the tracking for you right away.',
  'We open at 9 AM, Monday to Saturday.',
];

type OutcomeStatus = 'READ' | 'DELIVERED' | 'SENT' | 'FAILED';

export async function seedLocalAnalytics(now: Date = new Date()): Promise<{ seeded: boolean; messages: number }> {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error('seedLocalAnalytics must never run when NODE_ENV=production.');
  }

  await seedLocalTeamInbox();
  const prisma = getPrismaClient();
  // Only ever the workspace wired to the local mock Meta fixture: its access
  // token is the one value the API's local mock intercepts, so nothing that
  // touches this workspace can reach the real WhatsApp Cloud API.
  const connection = await prisma.whatsAppConnection.findFirst({
    where: { phoneNumberId: LOCAL_MOCK_PHONE_NUMBER_ID, wabaId: LOCAL_MOCK_WABA_ID },
  });
  if (!connection) {
    throw new Error('seedLocalAnalytics needs the local mock WhatsApp fixture (seed:local-whatsapp-test); refusing to seed.');
  }
  const scope = { organizationId: connection.organizationId, companyId: connection.companyId };
  const template = await prisma.whatsAppTemplate.findFirstOrThrow({
    where: { ...scope, connectionId: connection.id, name: 'local_test_template' },
  });

  if (await prisma.contact.findFirst({ where: { ...scope, waId: `${DEMO_WA_PREFIX}001` } })) {
    return { seeded: false, messages: 0 };
  }

  if (!(await prisma.aiAgent.findFirst({ where: scope }))) await seedLocalAiAgent();
  if (!(await prisma.automation.findFirst({ where: { ...scope, publishedVersionId: { not: null } } }))) {
    await seedLocalAutomations();
  }
  const agent = await prisma.aiAgent.findFirstOrThrow({ where: scope });
  const automations = await prisma.automation.findMany({
    where: { ...scope, publishedVersionId: { not: null } },
    orderBy: { createdAt: 'asc' },
  });
  const owner = await prisma.companyMembership.findFirstOrThrow({
    where: { ...scope, role: 'ORGANIZATION_OWNER', status: 'ACTIVE' },
  });
  const tags = await prisma.contactTag.findMany({ where: scope, orderBy: { name: 'asc' } });

  // --- fictional teammates (random unusable passwords: they cannot sign in) --
  const teammates: string[] = [owner.userId];
  for (const [email, displayName] of [
    ['demo.agent.sana@example.invalid', 'Sana Demo (agent)'],
    ['demo.agent.omar@example.invalid', 'Omar Demo (agent)'],
  ] as const) {
    const user = await prisma.user.upsert({
      where: { email },
      update: {},
      create: { email, displayName, passwordHash: await hashPassword(randomBytes(24).toString('base64')), emailVerifiedAt: now },
    });
    const orgMembership = await prisma.organizationMembership.upsert({
      where: { organizationId_userId: { organizationId: scope.organizationId, userId: user.id } },
      update: {},
      create: { organizationId: scope.organizationId, userId: user.id, role: 'AGENT', status: 'ACTIVE' },
    });
    await prisma.companyMembership.upsert({
      where: { organizationId_companyId_userId: { ...scope, userId: user.id } },
      update: {},
      create: { ...scope, organizationMembershipId: orgMembership.id, userId: user.id, role: 'AGENT', status: 'ACTIVE' },
    });
    teammates.push(user.id);
  }

  const random = rng(20260925);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const dayStart = (daysAgo: number) => {
    const d = new Date(now.getTime() - daysAgo * 24 * 60 * MINUTE);
    d.setUTCHours(0, 0, 0, 0);
    return d;
  };
  /** A random instant during a past day's business hours, never in the future. */
  const during = (daysAgo: number) =>
    new Date(Math.min(now.getTime() - 5 * MINUTE, dayStart(daysAgo).getTime() + (5 + random() * 12) * 60 * MINUTE));

  const outcome = (): OutcomeStatus => {
    const r = random();
    return r < 0.68 ? 'READ' : r < 0.86 ? 'DELIVERED' : r < 0.94 ? 'SENT' : 'FAILED';
  };
  const statusFields = (status: OutcomeStatus, at: Date) => ({
    status,
    sentAt: status === 'FAILED' ? null : at,
    deliveredAt: status === 'READ' || status === 'DELIVERED' ? new Date(at.getTime() + 4_000) : null,
    readAt: status === 'READ' ? new Date(at.getTime() + (2 + random() * 40) * MINUTE) : null,
    failedAt: status === 'FAILED' ? new Date(at.getTime() + 3_000) : null,
    safeErrorMessage: status === 'FAILED' ? 'WhatsApp could not deliver this message to the recipient.' : null,
  });

  let messageCount = 0;
  let thisMonthOutbound = 0;
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const countOutbound = (at: Date) => {
    messageCount += 1;
    if (at >= monthStart) thisMonthOutbound += 1;
  };

  const contacts: Array<{ id: string; conversationId: string; waId: string }> = [];
  const aiModels = [
    ['OPENAI', 'gpt-4o-mini'],
    ['ANTHROPIC', 'claude-sonnet-5'],
    ['GEMINI', 'gemini-2.5-flash'],
  ] as const;

  for (let i = 1; i <= 30; i += 1) {
    const waId = `${DEMO_WA_PREFIX}${String(i).padStart(3, '0')}`;
    const joinedDaysAgo = Math.floor(random() * DAYS);
    const createdAt = during(joinedDaysAgo);
    const contact = await prisma.contact.create({
      data: { ...scope, waId, displayName: `Demo Customer ${String(i).padStart(2, '0')}`, createdAt, city: pick(['Karachi', 'Lahore', 'Islamabad']) },
    });
    const conversation = await prisma.conversation.create({
      data: { ...scope, connectionId: connection.id, contactId: contact.id, createdAt },
    });
    contacts.push({ id: contact.id, conversationId: conversation.id, waId });
    if (tags.length > 0 && random() < 0.5) {
      await prisma.contactTagAssignment.create({ data: { ...scope, contactId: contact.id, tagId: pick(tags).id } });
    }

    let lastInboundAt: Date | null = null;
    let lastOutboundAt: Date | null = null;
    let lastHumanOutboundAt: Date | null = null;
    let firstHumanResponseMs: number | null = null;
    let lastHumanResponseMs: number | null = null;
    let lastMessageAt: Date = createdAt;
    const assignee = random() < 0.6 ? pick(teammates) : null;

    const exchanges = 1 + Math.floor(random() * 4);
    for (let e = 0; e < exchanges; e += 1) {
      const daysAgo = Math.max(0, joinedDaysAgo - e * (1 + Math.floor(random() * 4)));
      const inboundAt = during(daysAgo);
      if (inboundAt < createdAt) continue;
      const inbound = await prisma.message.create({
        data: {
          ...scope,
          conversationId: conversation.id,
          contactId: contact.id,
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: pick(INBOUND_TEXTS),
          metaMessageId: `wamid.demo-in-${randomUUID()}`,
          createdAt: inboundAt,
        },
      });
      messageCount += 1;
      lastInboundAt = inboundAt;
      lastMessageAt = inboundAt;

      const r = random();
      const delayMs = Math.round((r < 0.3 ? 0.3 + random() * 0.6 : r < 0.65 ? 1 + random() * 4 : r < 0.85 ? 5 + random() * 10 : r < 0.95 ? 15 + random() * 45 : 60 + random() * 180) * MINUTE);
      const replyAt = new Date(Math.min(now.getTime() - MINUTE, inboundAt.getTime() + delayMs));
      const who = random();

      if (who < 0.55) {
        // A teammate answers from the Inbox.
        const userId = assignee ?? pick(teammates);
        const status = outcome();
        await prisma.message.create({
          data: {
            ...scope,
            conversationId: conversation.id,
            contactId: contact.id,
            createdByUserId: userId,
            direction: 'OUTBOUND',
            source: 'HUMAN_INBOX',
            type: 'TEXT',
            body: pick(REPLY_TEXTS),
            metaMessageId: status === 'FAILED' ? null : `wamid.demo-out-${randomUUID()}`,
            clientRequestId: randomUUID(),
            createdAt: replyAt,
            ...statusFields(status, replyAt),
          },
        });
        countOutbound(replyAt);
        if (!lastHumanOutboundAt || lastHumanOutboundAt < inboundAt) {
          const elapsed = replyAt.getTime() - inboundAt.getTime();
          lastHumanResponseMs = elapsed;
          if (firstHumanResponseMs === null) firstHumanResponseMs = elapsed;
        }
        lastHumanOutboundAt = replyAt;
        lastOutboundAt = replyAt;
        lastMessageAt = replyAt;
      } else if (who < 0.8) {
        // The AI agent answers — or hands over, stays silent, or fails.
        const [provider, model] = pick(aiModels);
        const aiRoll = random();
        const aiStatus = aiRoll < 0.62 ? 'REPLIED' : aiRoll < 0.8 ? 'HANDOVER' : aiRoll < 0.9 ? 'NO_REPLY' : 'FAILED';
        const aiAt = new Date(Math.min(now.getTime() - MINUTE, inboundAt.getTime() + 3_000));
        let outboundMessageId: string | null = null;
        if (aiStatus === 'REPLIED') {
          const status = outcome();
          const reply = await prisma.message.create({
            data: {
              ...scope,
              conversationId: conversation.id,
              contactId: contact.id,
              direction: 'OUTBOUND',
              source: 'AI_AGENT',
              type: 'TEXT',
              body: pick(REPLY_TEXTS),
              metaMessageId: status === 'FAILED' ? null : `wamid.demo-ai-${randomUUID()}`,
              clientRequestId: randomUUID(),
              createdAt: aiAt,
              ...statusFields(status, aiAt),
            },
          });
          outboundMessageId = reply.id;
          countOutbound(aiAt);
          lastOutboundAt = aiAt;
          lastMessageAt = aiAt;
        }
        const failed = aiStatus === 'FAILED';
        const promptTokens = failed ? null : 350 + Math.floor(random() * 900);
        const completionTokens = failed ? null : 25 + Math.floor(random() * 160);
        await prisma.aiGeneration.create({
          data: {
            ...scope,
            agentId: agent.id,
            conversationId: conversation.id,
            contactId: contact.id,
            inboundMessageId: inbound.id,
            outboundMessageId,
            status: aiStatus,
            action: failed ? null : aiStatus === 'REPLIED' ? 'reply' : aiStatus === 'HANDOVER' ? 'handover' : 'no_reply',
            provider,
            model,
            inputPreview: inbound.body,
            promptTokens,
            completionTokens,
            totalTokens: promptTokens === null || completionTokens === null ? null : promptTokens + completionTokens,
            latencyMs: failed ? null : 600 + Math.floor(random() * 4200),
            errorCode: failed ? pick(['ai_provider_timeout', 'ai_provider_rate_limited']) : null,
            errorMessage: failed ? 'The provider did not answer in time.' : null,
            handedOver: aiStatus === 'HANDOVER',
            createdAt: aiAt,
            completedAt: aiAt,
          },
        });
      } else if (who < 0.9 && automations.length > 0) {
        // An automation replies with a Send Text step.
        const automation = pick(automations);
        const status = outcome();
        const reply = await prisma.message.create({
          data: {
            ...scope,
            conversationId: conversation.id,
            contactId: contact.id,
            direction: 'OUTBOUND',
            source: 'AUTOMATION',
            type: 'TEXT',
            body: 'Thanks for your message! Our team will get back to you shortly.',
            metaMessageId: status === 'FAILED' ? null : `wamid.demo-auto-${randomUUID()}`,
            clientRequestId: randomUUID(),
            createdAt: new Date(inboundAt.getTime() + 2_000),
            ...statusFields(status, new Date(inboundAt.getTime() + 2_000)),
          },
        });
        countOutbound(inboundAt);
        await prisma.automationRun.create({
          data: {
            ...scope,
            automationId: automation.id,
            automationVersionId: automation.publishedVersionId!,
            contactId: contact.id,
            conversationId: conversation.id,
            triggerMessageId: inbound.id,
            triggerText: inbound.body,
            status: 'COMPLETED',
            stepsExecuted: 3,
            startedAt: inboundAt,
            completedAt: new Date(inboundAt.getTime() + 2_500),
            steps: {
              create: [
                { ...scope, nodeId: 'trigger', nodeType: 'TRIGGER_MESSAGE_RECEIVED', status: 'COMPLETED', startedAt: inboundAt, completedAt: inboundAt },
                { ...scope, nodeId: 'condition', nodeType: 'CONDITION_MESSAGE_TEXT', status: 'COMPLETED', branch: 'true', startedAt: inboundAt, completedAt: inboundAt },
                {
                  ...scope,
                  nodeId: 'send',
                  nodeType: 'ACTION_SEND_TEXT',
                  status: 'COMPLETED',
                  output: { messageId: reply.id, status: reply.status },
                  startedAt: inboundAt,
                  completedAt: new Date(inboundAt.getTime() + 2_500),
                },
              ],
            },
          },
        });
        lastOutboundAt = reply.createdAt;
        lastMessageAt = reply.createdAt;
      }
      // Otherwise: nobody answered (yet).
    }

    const statusRoll = random();
    const status = statusRoll < 0.3 ? 'RESOLVED' : statusRoll < 0.45 ? 'PENDING' : 'OPEN';
    const statusChangedAt = status === 'OPEN' ? null : new Date(Math.min(now.getTime() - MINUTE, lastMessageAt.getTime() + 20 * MINUTE));
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        lastInboundAt,
        lastMessageAt,
        lastOutboundAt,
        lastHumanOutboundAt,
        firstHumanResponseMs,
        lastHumanResponseMs,
        assignedToUserId: assignee,
        status,
        statusChangedAt,
      },
    });
    if (statusChangedAt) {
      await prisma.auditEvent.create({
        data: {
          ...scope,
          actorUserId: assignee ?? pick(teammates),
          action: 'conversations.status_changed',
          entityType: 'conversation',
          entityId: conversation.id,
          metadata: { from: 'OPEN', to: status },
          occurredAt: statusChangedAt,
        },
      });
    }
    await prisma.contact.update({ where: { id: contact.id }, data: { lastMessageAt, lastContactedAt: lastOutboundAt } });
  }

  // --- automation failures and cancellations -----------------------------------
  if (automations.length > 0) {
    const failures = [
      ['ACTION_WEBHOOK', 'webhook_http_error', 'The webhook endpoint answered with HTTP 500.'],
      ['ACTION_SEND_TEMPLATE', 'send_template_failed', 'This template was already attempted and WhatsApp did not accept it.'],
      ['ACTION_WEBHOOK', 'webhook_timeout', 'The webhook endpoint did not answer within 10 seconds.'],
      ['ACTION_AI_AGENT', 'ai_provider_timeout', 'The provider did not answer in time.'],
    ] as const;
    for (let i = 0; i < 9; i += 1) {
      const target = pick(contacts);
      const automation = pick(automations);
      const startedAt = during(Math.floor(random() * DAYS));
      const [nodeType, errorCode, errorMessage] = pick(failures);
      const cancelled = i % 4 === 3;
      await prisma.automationRun.create({
        data: {
          ...scope,
          automationId: automation.id,
          automationVersionId: automation.publishedVersionId!,
          contactId: target.id,
          conversationId: target.conversationId,
          status: cancelled ? 'CANCELLED' : 'FAILED',
          stepsExecuted: 2,
          errorCode: cancelled ? null : errorCode,
          errorMessage: cancelled ? null : errorMessage,
          startedAt,
          completedAt: new Date(startedAt.getTime() + 11_000),
          steps: {
            create: [
              { ...scope, nodeId: 'trigger', nodeType: 'TRIGGER_MESSAGE_RECEIVED', status: 'COMPLETED', startedAt, completedAt: startedAt },
              cancelled
                ? { ...scope, nodeId: 'delay', nodeType: 'ACTION_DELAY', status: 'SKIPPED', startedAt, completedAt: startedAt }
                : { ...scope, nodeId: 'failing', nodeType, status: 'FAILED', errorCode, errorMessage, startedAt, completedAt: new Date(startedAt.getTime() + 11_000) },
            ],
          },
        },
      });
    }
  }

  // --- campaigns ------------------------------------------------------------
  const group = await prisma.group.upsert({
    where: { organizationId_companyId_name: { ...scope, name: 'Analytics demo audience' } },
    update: {},
    create: { ...scope, name: 'Analytics demo audience', description: 'Fictional contacts for local analytics review.' },
  });
  await prisma.contactGroup.createMany({
    data: contacts.map((c) => ({ ...scope, contactId: c.id, groupId: group.id })),
    skipDuplicates: true,
  });
  const campaignSpecs = [
    { name: 'Demo: Back to school offer', daysAgo: 26, status: 'COMPLETED' as const, failRate: 0.04, pendingRate: 0 },
    { name: 'Demo: Weekend flash sale', daysAgo: 12, status: 'COMPLETED' as const, failRate: 0.22, pendingRate: 0 },
    // PAUSED, not RUNNING: a RUNNING campaign with queued recipients would be
    // picked up by the worker's recovery sweep and actually dispatched.
    { name: 'Demo: New arrivals', daysAgo: 1, status: 'PAUSED' as const, failRate: 0.05, pendingRate: 0.35 },
  ];
  for (const spec of campaignSpecs) {
    const startedAt = during(spec.daysAgo);
    const campaign = await prisma.campaign.create({
      data: {
        ...scope,
        channel: 'WHATSAPP',
        name: spec.name,
        status: spec.status,
        groupId: group.id,
        connectionId: connection.id,
        templateId: template.id,
        totalRecipients: contacts.length,
        eligibleRecipients: contacts.length,
        createdByUserId: owner.userId,
        createdAt: new Date(startedAt.getTime() - 60 * MINUTE),
        startedAt,
        completedAt: spec.status === 'COMPLETED' ? new Date(startedAt.getTime() + 15 * MINUTE) : null,
        pausedAt: spec.status === 'PAUSED' ? new Date(startedAt.getTime() + 5 * MINUTE) : null,
      },
    });
    for (const target of contacts) {
      const sendAt = new Date(startedAt.getTime() + Math.floor(random() * 10) * MINUTE);
      if (random() < spec.pendingRate) {
        await prisma.campaignRecipient.create({
          data: { ...scope, campaignId: campaign.id, contactId: target.id, destination: target.waId, status: 'QUEUED', queuedAt: startedAt },
        });
        continue;
      }
      const failed = random() < spec.failRate;
      const status: OutcomeStatus = failed ? 'FAILED' : random() < 0.6 ? 'READ' : random() < 0.8 ? 'DELIVERED' : 'SENT';
      const metaMessageId = failed ? null : `wamid.demo-campaign-${randomUUID()}`;
      const fields = statusFields(status, sendAt);
      await prisma.campaignRecipient.create({
        data: {
          ...scope,
          campaignId: campaign.id,
          contactId: target.id,
          destination: target.waId,
          status,
          metaMessageId,
          failureReason: failed ? 'Recipient phone number is not on WhatsApp.' : null,
          queuedAt: startedAt,
          sentAt: fields.sentAt,
          deliveredAt: fields.deliveredAt,
          readAt: fields.readAt,
          failedAt: fields.failedAt,
        },
      });
      if (metaMessageId) {
        await prisma.message.create({
          data: {
            ...scope,
            conversationId: target.conversationId,
            contactId: target.id,
            templateId: template.id,
            direction: 'OUTBOUND',
            source: 'CAMPAIGN',
            type: 'TEMPLATE',
            body: `[Campaign: ${spec.name}] Template: ${template.name}`,
            metaMessageId,
            clientRequestId: randomUUID(),
            createdAt: sendAt,
            ...fields,
          },
        });
        countOutbound(sendAt);
      } else if (sendAt >= monthStart) {
        // Rejected before a message row existed — still reserved against quota.
        thisMonthOutbound += 1;
      }
    }
  }

  // --- teammate template sends and public API sends -----------------------------
  for (let i = 0; i < 8; i += 1) {
    const target = pick(contacts);
    const at = during(Math.floor(random() * DAYS));
    const isApi = i % 2 === 1;
    const clientRequestId = randomUUID();
    const status = outcome();
    await prisma.message.create({
      data: {
        ...scope,
        conversationId: target.conversationId,
        contactId: target.id,
        templateId: template.id,
        createdByUserId: isApi ? null : pick(teammates),
        direction: 'OUTBOUND',
        source: isApi ? 'PUBLIC_API' : 'HUMAN_INBOX',
        type: 'TEMPLATE',
        body: `Template: ${template.name}`,
        metaMessageId: status === 'FAILED' ? null : `wamid.demo-tpl-${randomUUID()}`,
        clientRequestId,
        createdAt: at,
        ...statusFields(status, at),
      },
    });
    countOutbound(at);
    if (isApi) {
      await prisma.apiIdempotencyKey.create({
        data: {
          ...scope,
          idempotencyKey: `demo-analytics-${clientRequestId}`,
          operation: 'messages.template',
          requestHash: '0'.repeat(64),
          clientRequestId,
          createdAt: at,
        },
      });
    }
  }

  // --- quota ledger: demo sends this month were "admitted" like real ones -----
  if (thisMonthOutbound > 0) {
    await prisma.outboundMessageUsagePeriod.upsert({
      where: { organizationId_companyId_periodStart: { ...scope, periodStart: monthStart } },
      update: { reservedCount: { increment: thisMonthOutbound } },
      create: { ...scope, periodStart: monthStart, reservedCount: thisMonthOutbound },
    });
  }

  return { seeded: true, messages: messageCount };
}

if (require.main === module) {
  seedLocalAnalytics()
    .then((result) => {
      // eslint-disable-next-line no-console
      console.log(
        result.seeded
          ? `Local analytics demo data seeded: ${result.messages} messages.`
          : 'Local analytics demo data already present — nothing to do.',
      );
      return getPrismaClient().$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error('Local analytics seed failed:', error);
      await getPrismaClient().$disconnect();
      process.exit(1);
    });
}
