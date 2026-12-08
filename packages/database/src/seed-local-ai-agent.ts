/**
 * LOCAL DEVELOPMENT / REVIEW ONLY — never referenced by the production seeds
 * (`seed:plans`, `seed:reviewer`, `seed:super-admin`) and never part of a
 * deploy step.
 *
 * Seeds a ready-to-review AI Agent on the local reviewer workspace:
 *
 *   - "CloudVision Assistant", ACTIVE, auto-reply and handover on
 *   - a provider config pointing at the deterministic local mock, so local
 *     review makes no paid OpenAI/Anthropic/Gemini call
 *   - two knowledge sources: a general FAQ and a delivery/returns note
 *
 * The mock key is only honoured when AI_LOCAL_MOCK=true, which env.ts refuses
 * under NODE_ENV=production — so even if this data reached a production
 * database it could not cause a provider call.
 *
 * Idempotent: safe to run repeatedly.
 */
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { createCredentialEncryptionProvider, maskToken } from '@cloudvision/shared';
import { getPrismaClient } from './client';
import { seedLocalWhatsAppTest } from './seed-local-whatsapp-test';
import { seedPlans } from './seed-plans';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

const AGENT_NAME = 'CloudVision Assistant';
/** Mirrors LOCAL_MOCK_API_KEY in apps/api — never a real credential. */
const LOCAL_MOCK_API_KEY = 'local-ai-mock-key';
const KEY_PURPOSE = 'ai_provider_api_key';

const FAQ_ITEMS = [
  { question: 'What are your business hours?', answer: 'Monday to Saturday, 9 AM to 6 PM.' },
  { question: 'What is your delivery time?', answer: 'Orders are delivered within three working days.' },
  { question: 'Do you deliver nationwide?', answer: 'Yes, we deliver to every major city in Pakistan.' },
  { question: 'Which payment methods do you accept?', answer: 'Bank transfer, cash on delivery and debit cards.' },
];

const RETURNS_NOTE = [
  'Returns are accepted within 14 days of delivery, provided the item is unused and in its original packaging.',
  '',
  'Refunds are issued to the original payment method within five working days of the returned item arriving at our warehouse.',
].join('\n');

export async function seedLocalAiAgent(): Promise<{ agentId: string; sourceIds: string[] }> {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error('seedLocalAiAgent must never run when NODE_ENV=production.');
  }

  // The same local reviewer workspace the other local seeds build on.
  const { templateId } = await seedLocalWhatsAppTest();
  await seedPlans();

  const prisma = getPrismaClient();
  const template = await prisma.whatsAppTemplate.findUniqueOrThrow({ where: { id: templateId } });
  const { organizationId, companyId } = template;

  // The AI Agent is a paid feature; Professional includes it locally.
  const professional = await prisma.plan.findUnique({ where: { code: 'professional' } });
  if (professional) {
    await prisma.workspaceSubscription.upsert({
      where: { organizationId_companyId: { organizationId, companyId } },
      update: { planId: professional.id, status: 'ACTIVE', activatedAt: new Date() },
      create: { organizationId, companyId, planId: professional.id, status: 'ACTIVE', activatedAt: new Date() },
    });
  }

  const agent = await prisma.aiAgent.upsert({
    where: { organizationId_companyId: { organizationId, companyId } },
    update: {
      name: AGENT_NAME,
      status: 'ACTIVE',
      systemInstructions:
        'We sell laptops and accessories. Confirm stock before promising delivery, and never quote a price that is not in the knowledge base.',
      tone: 'FRIENDLY',
      fallbackMessage: 'Let me get a colleague to help you with that.',
      autoReplyEnabled: true,
      handoverEnabled: true,
    },
    create: {
      organizationId,
      companyId,
      name: AGENT_NAME,
      description: 'Local review agent.',
      status: 'ACTIVE',
      systemInstructions:
        'We sell laptops and accessories. Confirm stock before promising delivery, and never quote a price that is not in the knowledge base.',
      tone: 'FRIENDLY',
      fallbackMessage: 'Let me get a colleague to help you with that.',
    },
  });

  // The provider row is created first so its id can be bound into the
  // ciphertext, exactly as the API does.
  const config = await prisma.aiProviderConfig.upsert({
    where: { organizationId_companyId: { organizationId, companyId } },
    update: { provider: 'OPENAI', model: 'local-mock' },
    create: { organizationId, companyId, provider: 'OPENAI', model: 'local-mock' },
  });

  const encryption = createCredentialEncryptionProvider({
    provider: process.env.CREDENTIAL_ENCRYPTION_PROVIDER ?? 'development',
    encryptionKey: process.env.CREDENTIAL_ENCRYPTION_KEY,
    nodeEnv,
  });
  const { ciphertext, ...metadata } = await encryption.encrypt(LOCAL_MOCK_API_KEY, {
    companyId,
    connectionId: config.id,
    purpose: KEY_PURPOSE,
  });
  await prisma.aiProviderConfig.update({
    where: { id: config.id },
    data: {
      encryptedApiKey: ciphertext,
      apiKeyEncryptionMetadata: metadata,
      apiKeyMaskedHint: maskToken(LOCAL_MOCK_API_KEY),
      status: 'CONNECTED',
      lastVerifiedAt: new Date(),
      lastErrorCode: null,
    },
  });

  // Every piece of review knowledge is far shorter than one chunk, so the
  // chunks here are simply the blocks themselves — no chunking rule is being
  // reimplemented.
  const sources: Array<{ title: string; type: 'FAQ' | 'TEXT'; content: string; chunks: Array<{ heading: string | null; content: string }> }> = [
    {
      title: 'General FAQ',
      type: 'FAQ',
      content: FAQ_ITEMS.map((item) => `Q: ${item.question}\nA: ${item.answer}`).join('\n\n'),
      chunks: FAQ_ITEMS.map((item) => ({ heading: item.question, content: `Q: ${item.question}\nA: ${item.answer}` })),
    },
    {
      title: 'Returns and refunds',
      type: 'TEXT',
      content: RETURNS_NOTE,
      chunks: RETURNS_NOTE.split(/\n{2,}/)
        .map((block) => block.trim())
        .filter(Boolean)
        .map((block) => ({ heading: 'Returns and refunds', content: block })),
    },
  ];

  const sourceIds: string[] = [];
  for (const draft of sources) {
    const existing = await prisma.knowledgeSource.findFirst({
      where: { organizationId, companyId, agentId: agent.id, title: draft.title },
    });
    const source = existing
      ? await prisma.knowledgeSource.update({
          where: { id: existing.id },
          data: { content: draft.content, status: 'READY', errorMessage: null },
        })
      : await prisma.knowledgeSource.create({
          data: {
            organizationId,
            companyId,
            agentId: agent.id,
            type: draft.type,
            title: draft.title,
            content: draft.content,
            status: 'READY',
          },
        });

    // Rewritten wholesale, so re-running never leaves stale chunks behind.
    await prisma.knowledgeChunk.deleteMany({ where: { sourceId: source.id } });
    await prisma.knowledgeChunk.createMany({
      data: draft.chunks.map((chunk, position) => ({
        organizationId,
        companyId,
        agentId: agent.id,
        sourceId: source.id,
        position,
        heading: chunk.heading,
        content: chunk.content,
      })),
    });
    // The same SQL the API's retriever uses — a chunk without a search vector
    // is invisible to retrieval.
    await prisma.$executeRawUnsafe(
      `UPDATE "knowledge_chunks"
          SET "search_vector" =
                setweight(to_tsvector('english', coalesce("heading", '')), 'A') ||
                setweight(to_tsvector('english', "content"), 'B')
        WHERE "source_id" = $1::uuid`,
      source.id,
    );
    sourceIds.push(source.id);
  }

  return { agentId: agent.id, sourceIds };
}

async function main(): Promise<void> {
  const { sourceIds } = await seedLocalAiAgent();
  console.warn(
    `Seeded the local review AI Agent ("${AGENT_NAME}") with ${sourceIds.length} knowledge sources, on the local mock provider — local only.`,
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
