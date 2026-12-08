/**
 * LOCAL DEVELOPMENT / REVIEW ONLY — never referenced by the production seeds
 * (`seed:plans`, `seed:reviewer`, `seed:super-admin`) and never shipped in a
 * deploy step.
 *
 * Seeds two ready-to-review automations on the local reviewer workspace, on
 * top of the fake CONNECTED WhatsApp connection and APPROVED template that
 * seed-local-whatsapp-test.ts creates:
 *
 *   A. "Keyword Pricing"   — inbound contains "price" -> send the approved template
 *   B. "Demo Follow-up"    — inbound contains "demo"  -> send text, wait 2 minutes,
 *                            send a follow-up text (plus a webhook step when
 *                            LOCAL_AUTOMATION_WEBHOOK_URL is set)
 *
 * Both are published and ACTIVE, so an inbound message in the local
 * environment starts a real run through the real queue.
 *
 * Idempotent — safe to run repeatedly (upserts by name, republishes the
 * graph only when it changed).
 */
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { emptyAutomationGraph, type AutomationGraph } from '@cloudvision/shared';
import { getPrismaClient } from './client';
import { seedLocalWhatsAppTest } from './seed-local-whatsapp-test';
import { seedPlans } from './seed-plans';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

const KEYWORD_PRICING = 'Keyword Pricing';
const DEMO_FOLLOW_UP = 'Demo Follow-up';

/** Optional local endpoint for the webhook step (e.g. a local n8n test URL). */
const LOCAL_WEBHOOK_URL = process.env.LOCAL_AUTOMATION_WEBHOOK_URL ?? '';

function pricingGraph(templateId: string): AutomationGraph {
  return {
    version: 1,
    nodes: [
      {
        id: 'trigger',
        type: 'TRIGGER_MESSAGE_RECEIVED',
        position: { x: 80, y: 40 },
        config: { operator: 'contains', value: 'price', caseSensitive: false },
      },
      {
        id: 'condition',
        type: 'CONDITION_MESSAGE_TEXT',
        position: { x: 80, y: 180 },
        config: { operator: 'contains', value: 'price', caseSensitive: false },
      },
      {
        id: 'send-template',
        type: 'ACTION_SEND_TEMPLATE',
        position: { x: -60, y: 340 },
        config: { templateId, bodyParameters: [], headerParameter: null },
      },
      {
        id: 'send-fallback',
        type: 'ACTION_SEND_TEXT',
        position: { x: 240, y: 340 },
        config: { text: 'Thanks for your message — someone from the team will reply shortly.' },
      },
    ],
    edges: [
      { id: 'e-trigger-condition', source: 'trigger', target: 'condition', branch: null },
      { id: 'e-condition-yes', source: 'condition', target: 'send-template', branch: 'YES' },
      { id: 'e-condition-no', source: 'condition', target: 'send-fallback', branch: 'NO' },
    ],
  };
}

function demoGraph(): AutomationGraph {
  const graph: AutomationGraph = {
    version: 1,
    nodes: [
      {
        id: 'trigger',
        type: 'TRIGGER_MESSAGE_RECEIVED',
        position: { x: 80, y: 40 },
        config: { operator: 'contains', value: 'demo', caseSensitive: false },
      },
      {
        id: 'ack',
        type: 'ACTION_SEND_TEXT',
        position: { x: 80, y: 180 },
        config: { text: "Thanks for your interest. We'll share more details shortly." },
      },
      { id: 'wait', type: 'ACTION_DELAY', position: { x: 80, y: 320 }, config: { amount: 2, unit: 'minutes' } },
      {
        id: 'follow-up',
        type: 'ACTION_SEND_TEXT',
        position: { x: 80, y: 460 },
        config: { text: 'Here is a short overview of what a demo covers. Would tomorrow suit you?' },
      },
    ],
    edges: [
      { id: 'e-trigger-ack', source: 'trigger', target: 'ack', branch: null },
      { id: 'e-ack-wait', source: 'ack', target: 'wait', branch: null },
      { id: 'e-wait-follow', source: 'wait', target: 'follow-up', branch: null },
    ],
  };

  // Only wired up when a local endpoint is configured — an unreachable URL
  // would make every review run end in a failed step.
  if (LOCAL_WEBHOOK_URL) {
    graph.nodes.push({
      id: 'notify',
      type: 'ACTION_WEBHOOK',
      position: { x: 80, y: 600 },
      config: { url: LOCAL_WEBHOOK_URL, body: { source: 'cloudvision-local-review' } },
    });
    graph.edges.push({ id: 'e-follow-notify', source: 'follow-up', target: 'notify', branch: null });
  }

  return graph;
}

export async function seedLocalAutomations(): Promise<{ automationIds: string[] }> {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error('seedLocalAutomations must never run when NODE_ENV=production.');
  }

  // The fake connection + approved template this review data builds on.
  const { templateId } = await seedLocalWhatsAppTest();
  await seedPlans();

  const prisma = getPrismaClient();
  const template = await prisma.whatsAppTemplate.findUniqueOrThrow({ where: { id: templateId } });
  const { organizationId, companyId } = template;

  // Automations need a plan that allows at least two active ones. Starter is
  // 0, so the local review workspace is put on Professional (5).
  const professional = await prisma.plan.findUnique({ where: { code: 'professional' } });
  if (professional) {
    await prisma.workspaceSubscription.upsert({
      where: { organizationId_companyId: { organizationId, companyId } },
      update: { planId: professional.id, status: 'ACTIVE', activatedAt: new Date() },
      create: { organizationId, companyId, planId: professional.id, status: 'ACTIVE', activatedAt: new Date() },
    });
  }

  const automationIds: string[] = [];
  for (const [name, description, graph] of [
    [KEYWORD_PRICING, 'Sends the approved template when someone asks about pricing.', pricingGraph(template.id)],
    [DEMO_FOLLOW_UP, 'Acknowledges a demo request, waits, then follows up.', demoGraph()],
  ] as const) {
    const existing = await prisma.automation.findFirst({ where: { organizationId, companyId, name } });
    const automation = existing
      ? await prisma.automation.update({
          where: { id: existing.id },
          data: { description, draftGraph: graph as never },
        })
      : await prisma.automation.create({
          data: {
            organizationId,
            companyId,
            name,
            description,
            status: 'DRAFT',
            draftGraph: (graph ?? emptyAutomationGraph()) as never,
          },
        });

    // Publish a fresh immutable version whenever the graph differs from the
    // one currently published, then make it ACTIVE.
    const published = automation.publishedVersionId
      ? await prisma.automationVersion.findUnique({ where: { id: automation.publishedVersionId } })
      : null;
    if (!published || JSON.stringify(published.graphDefinition) !== JSON.stringify(graph)) {
      const latest = await prisma.automationVersion.findFirst({
        where: { automationId: automation.id },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const version = await prisma.automationVersion.create({
        data: {
          automationId: automation.id,
          organizationId,
          companyId,
          version: (latest?.version ?? 0) + 1,
          graphDefinition: graph as never,
        },
      });
      await prisma.automation.update({ where: { id: automation.id }, data: { publishedVersionId: version.id } });
    }
    await prisma.automation.update({ where: { id: automation.id }, data: { status: 'ACTIVE' } });
    automationIds.push(automation.id);
  }

  return { automationIds };
}

async function main(): Promise<void> {
  const { automationIds } = await seedLocalAutomations();
  console.warn(
    `Seeded ${automationIds.length} local review automations ("${KEYWORD_PRICING}", "${DEMO_FOLLOW_UP}") — local only.`,
  );
  await getPrismaClient().$disconnect();
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
