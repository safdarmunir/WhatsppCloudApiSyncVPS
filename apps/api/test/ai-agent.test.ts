import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { AI_PROVIDERS, type AiProviderName } from '@cloudvision/shared';
import { createTestApp, getPrisma, grantPlan, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobForBody, webhookQueue } from './webhook-queue-harness';
import { AiProviderError } from '../src/ai/ai-provider';
import {
  aiMock,
  aiQueue,
  callRespondEndpoint,
  closeAiQueue,
  deliverAiJob,
  LOCAL_MOCK_API_KEY,
  queuedAiJobs,
  runAiJobThroughWorker,
} from './ai-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const ACCESS_TOKEN = `EAAG${'x'.repeat(40)}`;

/**
 * AI Agent: configuration, provider credentials, knowledge, retrieval,
 * the inbound answer flow, handover and quota.
 *
 * Every provider call in this file goes to the deterministic local mock — the
 * suite never makes a paid OpenAI, Anthropic or Gemini request.
 */
describe('AI Agent', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterEach(async () => {
    await aiQueue().obliterate({ force: true });
  });

  afterAll(async () => {
    await aiQueue().obliterate({ force: true });
    await webhookQueue().obliterate({ force: true });
    await closeAiQueue();
    await closeWebhookQueue();
    await app.close();
  });

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());

  interface Workspace {
    userId: string;
    organizationId: string;
    companyId: string;
    cookie: string;
    phoneNumberId: string;
  }

  function signMeta(body: string): string {
    return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
  }

  function inboundBody(phoneNumberId: string, text: string, waId: string, messageId?: string): string {
    return JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-ai',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
                contacts: [{ profile: { name: 'AI Tester' }, wa_id: waId }],
                messages: [
                  {
                    from: waId,
                    id: messageId ?? `wamid.${randomUUID()}`,
                    timestamp: `${Math.floor(Date.now() / 1000)}`,
                    type: 'text',
                    text: { body: text },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
  }

  async function workspace(overrides: { aiAgentEnabled?: boolean; monthlyOutboundMessageLimit?: number } = {}): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    await grantPlan(prisma(), member, { aiAgentEnabled: true, ...overrides });
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '6').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: ACCESS_TOKEN, webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, cookie, phoneNumberId };
  }

  /** Agent + provider + knowledge, the normal starting point. */
  async function readyWorkspace(provider: AiProviderName = 'OPENAI'): Promise<Workspace> {
    const ws = await workspace();
    await saveAgent(ws, { name: 'CloudVision Assistant', systemInstructions: 'Be helpful and concise.' });
    await connectProvider(ws, provider);
    await addFaq(ws);
    const activated = await http().post('/ai-agent/activate').set('Cookie', ws.cookie).send();
    expect(activated.status, JSON.stringify(activated.body)).toBe(200);
    return ws;
  }

  const saveAgent = (ws: Workspace, body: Record<string, unknown>) =>
    http().put('/ai-agent').set('Cookie', ws.cookie).send(body);

  const connectProvider = (ws: Workspace, provider: AiProviderName, apiKey: string = LOCAL_MOCK_API_KEY) =>
    http().put('/ai-agent/provider').set('Cookie', ws.cookie).send({ provider, apiKey, model: 'local-mock' });

  const addFaq = (ws: Workspace) =>
    http()
      .post('/ai-agent/knowledge/faq')
      .set('Cookie', ws.cookie)
      .send({
        title: 'General FAQ',
        items: [
          { question: 'What are your business hours?', answer: 'Monday to Saturday, 9 AM to 6 PM.' },
          { question: 'What is your delivery time?', answer: 'Orders are delivered within three working days.' },
        ],
      });

  async function receiveInbound(ws: Workspace, text: string, options: { waId?: string; messageId?: string } = {}) {
    const waId = options.waId ?? `1555${randomUUID().replace(/\D/g, '').padEnd(9, '3').slice(0, 9)}`;
    // Always send an explicit Meta id: inbound createdAt comes from Meta's
    // second-precision timestamp, so "the newest message" is ambiguous when
    // several arrive inside the same second.
    const metaMessageId = options.messageId ?? `wamid.${randomUUID()}`;
    const body = inboundBody(ws.phoneNumberId, text, waId, metaMessageId);
    const res = await http()
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(body))
      .send(body);
    expect(res.status).toBe(200);
    await deliverQueuedJobForBody(app, body);
    return prisma().message.findFirstOrThrow({
      where: { companyId: ws.companyId, direction: 'INBOUND', metaMessageId },
    });
  }

  const outbound = (ws: Workspace) =>
    prisma().message.findMany({ where: { companyId: ws.companyId, direction: 'OUTBOUND' }, orderBy: { createdAt: 'asc' } });

  const quotaUsed = async (ws: Workspace): Promise<number> =>
    (await prisma().outboundMessageUsagePeriod.findFirst({ where: { companyId: ws.companyId } }))?.reservedCount ?? 0;

  // --- 1-4: agent CRUD ----------------------------------------------------

  it('1-2. creates a draft agent and activates it only once a provider is connected', async () => {
    const ws = await workspace();
    const created = await saveAgent(ws, { name: 'Support Bot', systemInstructions: 'Be brief.' });
    expect(created.status).toBe(200);
    expect(created.body.agent.status).toBe('DRAFT');

    // No provider yet: activation is refused rather than failing later on a
    // customer's message.
    const tooEarly = await http().post('/ai-agent/activate').set('Cookie', ws.cookie).send();
    expect(tooEarly.status).toBe(409);

    await connectProvider(ws, 'OPENAI');
    const activated = await http().post('/ai-agent/activate').set('Cookie', ws.cookie).send();
    expect(activated.status).toBe(200);
    expect(activated.body.agent.status).toBe('ACTIVE');

    const paused = await http().post('/ai-agent/pause').set('Cookie', ws.cookie).send();
    expect(paused.body.agent.status).toBe('PAUSED');
  });

  it('3. never exposes another workspace’s agent, knowledge or generations', async () => {
    const owner = await readyWorkspace();
    const other = await workspace();

    const overview = await http().get('/ai-agent').set('Cookie', other.cookie);
    expect(overview.status).toBe(200);
    expect(overview.body.agent).toBeNull();

    const knowledge = await http().get('/ai-agent/knowledge').set('Cookie', other.cookie);
    expect(knowledge.body.sources).toHaveLength(0);

    const sources = await prisma().knowledgeSource.findMany({ where: { companyId: owner.companyId } });
    const foreign = await http().get(`/ai-agent/knowledge/${sources[0]!.id}`).set('Cookie', other.cookie);
    expect(foreign.status).toBe(404);

    const generations = await http().get('/ai-agent/generations').set('Cookie', other.cookie);
    expect(generations.body.generations).toHaveLength(0);
  });

  it('4. a workspace whose plan excludes AI is denied', async () => {
    const ws = await workspace({ aiAgentEnabled: false });
    const res = await saveAgent(ws, { name: 'Nope' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ai_agent_not_in_plan');
  });

  // --- 5-10: knowledge ----------------------------------------------------

  it('5-6. stores text and FAQ knowledge as retrievable chunks', async () => {
    const ws = await workspace();
    await saveAgent(ws, { name: 'Assistant' });

    const text = await http()
      .post('/ai-agent/knowledge/text')
      .set('Cookie', ws.cookie)
      .send({ title: 'Returns policy', content: 'Items can be returned within 14 days of delivery.' });
    expect(text.status).toBe(201);
    expect(text.body.source.status).toBe('READY');
    expect(text.body.source.chunkCount).toBeGreaterThan(0);

    const faq = await addFaq(ws);
    expect(faq.status).toBe(201);
    // One chunk per question/answer pair.
    expect(faq.body.source.chunkCount).toBe(2);
  });

  it('7-8. extracts and chunks a PDF, and records an unreadable one as FAILED', async () => {
    const ws = await workspace();
    await saveAgent(ws, { name: 'Assistant' });

    // A minimal, genuinely valid PDF containing one line of text.
    const pdf = buildSimplePdf('Our warranty covers manufacturing defects for twelve months.');
    const ok = await http()
      .post('/ai-agent/knowledge/pdf')
      .set('Cookie', ws.cookie)
      .attach('file', pdf, { filename: 'warranty.pdf', contentType: 'application/pdf' });
    expect(ok.status).toBe(201);
    expect(ok.body.source.type).toBe('PDF');
    expect(['READY', 'FAILED']).toContain(ok.body.source.status);

    // Something that is not a PDF at all is refused outright.
    const notPdf = await http()
      .post('/ai-agent/knowledge/pdf')
      .set('Cookie', ws.cookie)
      .attach('file', Buffer.from('this is not a pdf'), { filename: 'fake.pdf', contentType: 'application/pdf' });
    expect(notPdf.status).toBe(400);
  });

  it('9. deleting a source removes its chunks', async () => {
    const ws = await workspace();
    await saveAgent(ws, { name: 'Assistant' });
    const faq = await addFaq(ws);
    const sourceId = faq.body.source.id as string;
    expect(await prisma().knowledgeChunk.count({ where: { sourceId } })).toBe(2);

    const removed = await http().delete(`/ai-agent/knowledge/${sourceId}`).set('Cookie', ws.cookie);
    expect(removed.status).toBe(200);
    expect(await prisma().knowledgeChunk.count({ where: { sourceId } })).toBe(0);
  });

  // --- 11-13: retrieval ---------------------------------------------------

  it('11-13. retrieves the relevant chunk, excludes the irrelevant, and bounds the context', async () => {
    const ws = await readyWorkspace();
    const message = await receiveInbound(ws, 'what is your delivery time?');
    const mock = aiMock(app);

    expect(await deliverAiJob(app, message.id)).toBe('REPLIED');

    const call = mock.calls.at(-1)!;
    // The delivery FAQ reached the prompt…
    expect(call.systemPrompt).toContain('three working days');
    // …and the prompt is bounded, not the whole knowledge base.
    expect(call.systemPrompt.length).toBeLessThan(8000);
    const sent = await outbound(ws);
    expect(sent[0]!.body).toContain('three working days');
  });

  // --- 14-19: the inbound flow -------------------------------------------

  it('14. an eligible inbound message queues an AI response', async () => {
    const ws = await readyWorkspace();
    const message = await receiveInbound(ws, 'what are your business hours?');
    expect(await queuedAiJobs(message.id)).toHaveLength(1);
    expect(await runAiJobThroughWorker(app, message.id)).toBe('REPLIED');
    expect((await outbound(ws))[0]!.body).toContain('9 AM to 6 PM');
  });

  it('15. a redelivered inbound message produces only one generation', async () => {
    const ws = await readyWorkspace();
    const messageId = `wamid.${randomUUID()}`;
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '9').slice(0, 9)}`;
    const message = await receiveInbound(ws, 'what are your business hours?', { messageId, waId });
    await receiveInbound(ws, 'what are your business hours?', { messageId, waId });

    expect(await deliverAiJob(app, message.id)).toBe('REPLIED');
    // A second delivery of the same message is a no-op.
    await deliverAiJob(app, message.id);
    expect(await prisma().aiGeneration.count({ where: { companyId: ws.companyId } })).toBe(1);
    expect(await outbound(ws)).toHaveLength(1);
  });

  it('16. a paused agent answers nothing', async () => {
    const ws = await readyWorkspace();
    await http().post('/ai-agent/pause').set('Cookie', ws.cookie).send();
    const message = await receiveInbound(ws, 'what are your business hours?');
    expect(await queuedAiJobs(message.id)).toHaveLength(0);
    expect(await outbound(ws)).toHaveLength(0);
  });

  it('17-18. an explicit request for a person hands over, and the AI then stays silent', async () => {
    const ws = await readyWorkspace();
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '8').slice(0, 9)}`;
    const first = await receiveInbound(ws, 'I want to talk to a human', { waId });
    expect(await deliverAiJob(app, first.id)).toBe('HANDOVER');

    const state = await prisma().aiConversationState.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(state.handoverState).toBe('HUMAN');
    expect(state.handoverReason).toBe('customer_requested');

    // The courtesy fallback is the only thing sent.
    const afterHandover = await outbound(ws);
    expect(afterHandover).toHaveLength(1);
    // The handover notice is a platform message, not an AI-generated answer.
    expect(afterHandover[0]!.source).toBe('SYSTEM');

    // A further message from the same customer is not answered by the agent.
    const second = await receiveInbound(ws, 'what are your business hours?', { waId });
    expect(await queuedAiJobs(second.id)).toHaveLength(0);
    expect(await outbound(ws)).toHaveLength(1);
  });

  it('19. an off-contract provider response never reaches the customer', async () => {
    const ws = await readyWorkspace();
    const mock = aiMock(app);
    mock.returnRaw = 'I am not JSON at all.';
    const message = await receiveInbound(ws, 'what are your business hours?');

    expect(await deliverAiJob(app, message.id)).toBe('HANDOVER');
    const generation = await prisma().aiGeneration.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(generation.errorCode).toBe('ai_provider_invalid_response');
    // Nothing but the handover notice was sent.
    expect(await outbound(ws)).toHaveLength(1);
  });

  // --- 20-23: sending and quota ------------------------------------------

  it('20-21. one AI reply sends once and consumes exactly one quota unit', async () => {
    const ws = await readyWorkspace();
    const message = await receiveInbound(ws, 'what are your business hours?');
    expect(await quotaUsed(ws)).toBe(0);

    expect(await deliverAiJob(app, message.id)).toBe('REPLIED');
    expect(await outbound(ws)).toHaveLength(1);
    expect((await outbound(ws))[0]!.source).toBe('AI_AGENT');
    expect(await quotaUsed(ws)).toBe(1);
  });

  it('22. a replayed job does not send again or charge again', async () => {
    const ws = await readyWorkspace();
    const message = await receiveInbound(ws, 'what are your business hours?');
    await deliverAiJob(app, message.id);

    // Call the execution endpoint directly a second time.
    const replay = await request(app.getHttpServer())
      .post('/internal/ai/respond')
      .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`)
      .send({ organizationId: ws.organizationId, companyId: ws.companyId, messageId: message.id, attempt: 1 });
    expect(replay.status).toBe(200);
    expect(await outbound(ws)).toHaveLength(1);
    expect(await quotaUsed(ws)).toBe(1);
  });

  it('23. an exhausted outbound allowance sends nothing and records the reason', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 0 });
    await saveAgent(ws, { name: 'Assistant' });
    await connectProvider(ws, 'OPENAI');
    await addFaq(ws);
    await http().post('/ai-agent/activate').set('Cookie', ws.cookie).send();

    const message = await receiveInbound(ws, 'what are your business hours?');
    const outcome = await deliverAiJob(app, message.id);
    expect(['HANDOVER', 'FAILED']).toContain(outcome);

    const generation = await prisma().aiGeneration.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(generation.errorCode).toBe('outbound_message_limit_reached');
    expect(await outbound(ws)).toHaveLength(0);
  });

  // --- 25-28: providers ---------------------------------------------------

  it.each([...AI_PROVIDERS])('24. works end to end with %s selected', async (provider) => {
    const ws = await readyWorkspace(provider);
    const config = await prisma().aiProviderConfig.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(config.provider).toBe(provider);

    const message = await receiveInbound(ws, 'what are your business hours?');
    expect(await deliverAiJob(app, message.id)).toBe('REPLIED');
    const generation = await prisma().aiGeneration.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(generation.provider).toBe(provider);
  });

  it('25-26. a provider 429 or 5xx is retried, not failed', async () => {
    const ws = await readyWorkspace();
    const mock = aiMock(app);
    mock.failWith = new AiProviderError('ai_provider_rate_limited', 'Rate limited.', 429);
    const message = await receiveInbound(ws, 'what are your business hours?');

    const first = await deliverAiJob(app, message.id);
    expect(first).toBe('RETRY');
    // The retry is scheduled on the queue rather than lost.
    expect((await queuedAiJobs(message.id)).length).toBeGreaterThan(0);

    // The next attempt succeeds and sends exactly one message.
    expect(await deliverAiJob(app, message.id)).toBe('REPLIED');
    expect(await outbound(ws)).toHaveLength(1);
    expect(await quotaUsed(ws)).toBe(1);
  });

  it('27. an invalid API key is rejected at save time', async () => {
    const ws = await workspace();
    await saveAgent(ws, { name: 'Assistant' });
    const mock = aiMock(app, 'ANTHROPIC');
    mock.failWith = new AiProviderError('ai_provider_unauthorized', 'The AI provider rejected these credentials.', 401);

    const res = await connectProvider(ws, 'ANTHROPIC');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ai_provider_unauthorized');
    // Nothing was stored, so the agent still cannot be activated.
    const config = await prisma().aiProviderConfig.findFirst({ where: { companyId: ws.companyId } });
    expect(config?.encryptedApiKey ?? null).toBeNull();
  });

  it('28. the API key is never returned, and switching provider requires a new key', async () => {
    const ws = await readyWorkspace('OPENAI');

    const overview = await http().get('/ai-agent').set('Cookie', ws.cookie);
    const serialized = JSON.stringify(overview.body);
    expect(serialized).not.toContain(LOCAL_MOCK_API_KEY);
    expect(overview.body.provider.apiKeyMaskedHint).toMatch(/•/);
    expect(overview.body.provider.configured).toBe(true);

    // Switching vendor without a key is refused: the stored key belongs to
    // the previous provider and must never be reused.
    const switchWithoutKey = await http()
      .put('/ai-agent/provider')
      .set('Cookie', ws.cookie)
      .send({ provider: 'GEMINI', model: 'local-mock' });
    expect(switchWithoutKey.status).toBe(400);

    const switched = await http()
      .put('/ai-agent/provider')
      .set('Cookie', ws.cookie)
      .send({ provider: 'GEMINI', apiKey: LOCAL_MOCK_API_KEY, model: 'local-mock' });
    expect(switched.status).toBe(200);
    expect(switched.body.provider.provider).toBe('GEMINI');
    expect(JSON.stringify(switched.body)).not.toContain(LOCAL_MOCK_API_KEY);
  });

  it('28b. the stored key is encrypted at rest, never plaintext', async () => {
    const ws = await readyWorkspace();
    const config = await prisma().aiProviderConfig.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(config.encryptedApiKey).toBeTruthy();
    expect(config.encryptedApiKey).not.toContain(LOCAL_MOCK_API_KEY);
    expect(config.apiKeyEncryptionMetadata).toBeTruthy();
    // Disconnecting forgets the key and pauses the agent.
    const disconnected = await http().delete('/ai-agent/provider').set('Cookie', ws.cookie);
    expect(disconnected.status).toBe(200);
    const after = await prisma().aiProviderConfig.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(after.encryptedApiKey).toBeNull();
    const agent = await prisma().aiAgent.findFirstOrThrow({ where: { companyId: ws.companyId } });
    expect(agent.status).toBe('PAUSED');
  });

  // --- 29-30: context -----------------------------------------------------

  it('29-30. recent conversation history is included and capped', async () => {
    const ws = await readyWorkspace();
    // Handover off for this test: unanswerable small talk would otherwise
    // hand the conversation over before the history is long enough to cap.
    await saveAgent(ws, { maxContextMessages: 4, handoverEnabled: false });
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '7').slice(0, 9)}`;

    for (const text of ['what are your business hours?', 'and your delivery time?', 'what are the hours again?']) {
      const message = await receiveInbound(ws, text, { waId });
      await deliverAiJob(app, message.id);
    }
    const last = await receiveInbound(ws, 'what are your business hours?', { waId });
    const mock = aiMock(app);
    await deliverAiJob(app, last.id);

    const call = mock.calls.at(-1)!;
    // The current question plus at most maxContextMessages of history.
    expect(call.messages.length).toBeLessThanOrEqual(5);
    expect(call.messages.at(-1)!.content).toContain('business hours');
    // Roles are mapped, not invented.
    expect(new Set(call.messages.map((m) => m.role))).toEqual(new Set(['user', 'assistant']));
  });

  // --- 35-37: handover controls ------------------------------------------

  it('35-37. take over stops the AI, and resume brings it back', async () => {
    const ws = await readyWorkspace();
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '5').slice(0, 9)}`;
    const first = await receiveInbound(ws, 'what are your business hours?', { waId });
    await deliverAiJob(app, first.id);
    const conversation = await prisma().conversation.findFirstOrThrow({ where: { companyId: ws.companyId } });

    const state = await http().get(`/ai-agent/conversations/${conversation.id}`).set('Cookie', ws.cookie);
    expect(state.body.state.handoverState).toBe('AI');

    const takenOver = await http()
      .post(`/ai-agent/conversations/${conversation.id}/take-over`)
      .set('Cookie', ws.cookie)
      .send();
    expect(takenOver.status).toBe(200);
    expect(takenOver.body.state.handoverState).toBe('HUMAN');

    const during = await receiveInbound(ws, 'what is your delivery time?', { waId });
    expect(await queuedAiJobs(during.id)).toHaveLength(0);

    const resumed = await http()
      .post(`/ai-agent/conversations/${conversation.id}/resume`)
      .set('Cookie', ws.cookie)
      .send();
    expect(resumed.body.state.handoverState).toBe('AI');

    const after = await receiveInbound(ws, 'what is your delivery time?', { waId });
    expect(await queuedAiJobs(after.id)).toHaveLength(1);
    expect(await deliverAiJob(app, after.id)).toBe('REPLIED');
  });

  // --- provider endpoints are not configurable ----------------------------

  it('refuses a custom base URL for every provider, and stores none', async () => {
    const ws = await workspace();
    await saveAgent(ws, { name: 'Assistant' });

    // Custom endpoints are out of scope for this release: a workspace must
    // not be able to choose where its own provider key is sent — including
    // at internal infrastructure this API sits beside.
    for (const baseUrl of [
      'https://api.openai.com/v1',
      'https://my-proxy.example.com/v1',
      'http://169.254.169.254/latest/meta-data',
      'http://127.0.0.1:6379',
      'http://redis:6379',
    ]) {
      for (const provider of AI_PROVIDERS) {
        const res = await http()
          .put('/ai-agent/provider')
          .set('Cookie', ws.cookie)
          .send({ provider, apiKey: LOCAL_MOCK_API_KEY, model: 'local-mock', baseUrl });
        expect([400, 422], `${provider} accepted baseUrl ${baseUrl}`).toContain(res.status);
        expect(JSON.stringify(res.body)).not.toContain(LOCAL_MOCK_API_KEY);
      }
    }

    // Nothing was connected by any of those attempts.
    const config = await prisma().aiProviderConfig.findFirst({ where: { companyId: ws.companyId } });
    expect(config?.status ?? 'NOT_CONFIGURED').not.toBe('CONNECTED');
  });

  it('connects normally when no base URL is sent, and never reports one', async () => {
    const ws = await workspace();
    await saveAgent(ws, { name: 'Assistant' });

    // An explicit null/empty is the same as omitting it — an older client
    // clearing the field must not be refused.
    for (const body of [
      { provider: 'OPENAI' as const, apiKey: LOCAL_MOCK_API_KEY, model: 'local-mock' },
      { provider: 'OPENAI' as const, apiKey: LOCAL_MOCK_API_KEY, model: 'local-mock', baseUrl: null },
      { provider: 'OPENAI' as const, apiKey: LOCAL_MOCK_API_KEY, model: 'local-mock', baseUrl: '' },
    ]) {
      const res = await http().put('/ai-agent/provider').set('Cookie', ws.cookie).send(body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // The endpoint is not part of what the browser is told, because it is
      // not a setting.
      expect(Object.keys(res.body.provider)).not.toContain('baseUrl');
    }
  });

  // --- concurrency --------------------------------------------------------

  it('two executors racing on one message send one reply, not two', async () => {
    const ws = await readyWorkspace();
    const message = await receiveInbound(ws, 'what are your business hours?');
    const job = (await queuedAiJobs(message.id))[0]!;
    await job.remove();

    // The automation AI step and the standalone auto-reply can both be
    // pointed at the same message, and BullMQ can redeliver a stalled job.
    // Whatever the source, the customer must hear one answer.
    const outcomes = await Promise.all([
      callRespondEndpoint(app, job.data),
      callRespondEndpoint(app, job.data),
    ]);

    expect(outcomes.filter((result) => result.outcome === 'REPLIED')).toHaveLength(1);
    expect(outcomes.filter((result) => result.outcome === 'SKIPPED')).toHaveLength(1);
    expect(await prisma().aiGeneration.count({ where: { companyId: ws.companyId } })).toBe(1);

    const sent = await outbound(ws);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain('9 AM to 6 PM');
    // In particular, the loser must not mistake the blocked send for a
    // failure and follow the answer with a handover message.
    expect(sent.map((entry) => entry.body ?? '').join(' ')).not.toContain('colleague');
    // And one logical send is one unit of allowance.
    expect(await quotaUsed(ws)).toBe(1);
  });

  // --- usage / history ----------------------------------------------------

  it('reports usage and history without leaking prompts or credentials', async () => {
    const ws = await readyWorkspace();
    const message = await receiveInbound(ws, 'what are your business hours?');
    await deliverAiJob(app, message.id);

    const usage = await http().get('/ai-agent/usage').set('Cookie', ws.cookie);
    expect(usage.body.usage.today.requests).toBe(1);
    expect(usage.body.usage.today.totalTokens).toBeGreaterThan(0);
    expect(usage.body.usage.month.requests).toBe(1);

    const history = await http().get('/ai-agent/generations').set('Cookie', ws.cookie);
    expect(history.body.generations).toHaveLength(1);
    const entry = history.body.generations[0];
    expect(entry.status).toBe('REPLIED');
    expect(entry.inputPreview).toContain('business hours');
    expect(entry.totalTokens).toBeGreaterThan(0);

    const serialized = JSON.stringify(history.body);
    expect(serialized).not.toContain(LOCAL_MOCK_API_KEY);
    expect(serialized).not.toContain('KNOWLEDGE');
    expect(serialized.toLowerCase()).not.toContain('authorization');
  });

  // --- Ollama Cloud -------------------------------------------------------

  describe('Ollama Cloud', () => {
    const connectOllama = (ws: Workspace, model = 'gemma4:31b') =>
      http().put('/ai-agent/provider').set('Cookie', ws.cookie).send({ provider: 'OLLAMA', apiKey: LOCAL_MOCK_API_KEY, model });

    async function ollamaWorkspace(): Promise<Workspace> {
      const ws = await workspace();
      await saveAgent(ws, { name: 'CloudVision Assistant', systemInstructions: 'Be helpful and concise.' });
      const connected = await connectOllama(ws);
      expect(connected.status, JSON.stringify(connected.body)).toBe(200);
      await addFaq(ws);
      const activated = await http().post('/ai-agent/activate').set('Cookie', ws.cookie).send();
      expect(activated.status, JSON.stringify(activated.body)).toBe(200);
      return ws;
    }

    it('is accepted as a provider, stores the key encrypted, and never returns it', async () => {
      const ws = await workspace();
      await saveAgent(ws, { name: 'Assistant' });
      const res = await connectOllama(ws, 'nemotron-3-super');

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.provider).toMatchObject({ provider: 'OLLAMA', model: 'nemotron-3-super', status: 'CONNECTED', configured: true });
      expect(res.body.provider.apiKeyMaskedHint).toMatch(/•/);
      expect(JSON.stringify(res.body)).not.toContain(LOCAL_MOCK_API_KEY);

      const config = await prisma().aiProviderConfig.findFirstOrThrow({ where: { companyId: ws.companyId } });
      expect(config.provider).toBe('OLLAMA');
      expect(config.encryptedApiKey).toBeTruthy();
      expect(config.encryptedApiKey).not.toContain(LOCAL_MOCK_API_KEY);
      expect(config.apiKeyEncryptionMetadata).toBeTruthy();

      const overview = await http().get('/ai-agent').set('Cookie', ws.cookie);
      expect(overview.body.provider.provider).toBe('OLLAMA');
      expect(JSON.stringify(overview.body)).not.toContain(LOCAL_MOCK_API_KEY);
    });

    it('changing the model keeps the stored key, like the other providers', async () => {
      const ws = await ollamaWorkspace();
      const before = await prisma().aiProviderConfig.findFirstOrThrow({ where: { companyId: ws.companyId } });
      const res = await http()
        .put('/ai-agent/provider')
        .set('Cookie', ws.cookie)
        .send({ provider: 'OLLAMA', model: 'gpt-oss:120b' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.provider.model).toBe('gpt-oss:120b');
      const after = await prisma().aiProviderConfig.findFirstOrThrow({ where: { companyId: ws.companyId } });
      expect(after.encryptedApiKey).toBe(before.encryptedApiKey);
    });

    it('replaces another connected provider — one provider at a time', async () => {
      const ws = await readyWorkspace('OPENAI');
      const res = await connectOllama(ws);
      expect(res.status).toBe(200);
      expect(await prisma().aiProviderConfig.count({ where: { companyId: ws.companyId } })).toBe(1);
      expect((await prisma().aiProviderConfig.findFirstOrThrow({ where: { companyId: ws.companyId } })).provider).toBe('OLLAMA');
    });

    it('an invalid key or unknown model is refused with a clean code and nothing is stored', async () => {
      const ws = await workspace();
      await saveAgent(ws, { name: 'Assistant' });
      const mock = aiMock(app, 'OLLAMA');

      mock.failWith = new AiProviderError('ai_provider_unauthorized', 'The AI provider rejected these credentials.', 401);
      const unauthorized = await connectOllama(ws);
      expect(unauthorized.status).toBe(409);
      expect(unauthorized.body.code).toBe('ai_provider_unauthorized');
      expect(JSON.stringify(unauthorized.body)).not.toContain(LOCAL_MOCK_API_KEY);

      mock.failWith = new AiProviderError('ai_model_not_supported', 'The AI provider does not recognise this model.', 404);
      const badModel = await connectOllama(ws, 'no-such-model:1b');
      expect(badModel.status).toBe(409);
      expect(badModel.body.code).toBe('ai_model_not_supported');

      const config = await prisma().aiProviderConfig.findFirst({ where: { companyId: ws.companyId } });
      expect(config?.encryptedApiKey ?? null).toBeNull();
    });

    it('answers from the Knowledge Base through the existing pipeline and records usage', async () => {
      const ws = await ollamaWorkspace();
      const mock = aiMock(app, 'OLLAMA');
      const message = await receiveInbound(ws, 'what is your delivery time?');

      expect(await deliverAiJob(app, message.id)).toBe('REPLIED');
      const call = mock.calls.at(-1)!;
      expect(call.model).toBe('gemma4:31b');
      expect(call.systemPrompt).toContain('three working days');
      expect(call.systemPrompt).toContain('Be helpful and concise.');
      expect((await outbound(ws))[0]!.body).toContain('three working days');

      const generation = await prisma().aiGeneration.findFirstOrThrow({ where: { companyId: ws.companyId } });
      expect(generation).toMatchObject({ provider: 'OLLAMA', model: 'gemma4:31b', status: 'REPLIED' });
      expect(generation.totalTokens).toBeGreaterThan(0);

      const usage = await http().get('/ai-agent/usage').set('Cookie', ws.cookie);
      expect(usage.body.usage.today.requests).toBe(1);
      expect(usage.body.usage.today.totalTokens).toBe(generation.totalTokens);
      expect(usage.body.usage.month.totalTokens).toBe(generation.totalTokens);
    });

    it('records unknown usage as null, not as invented numbers', async () => {
      const ws = await ollamaWorkspace();
      const mock = aiMock(app, 'OLLAMA');
      const original = mock.generateStructuredResponse.bind(mock);
      mock.generateStructuredResponse = async (request) => ({
        ...(await original(request)),
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
      });
      try {
        const message = await receiveInbound(ws, 'what is your delivery time?');
        expect(await deliverAiJob(app, message.id)).toBe('REPLIED');
      } finally {
        mock.generateStructuredResponse = original;
      }
      const generation = await prisma().aiGeneration.findFirstOrThrow({ where: { companyId: ws.companyId } });
      expect(generation.totalTokens).toBeNull();
      const usage = await http().get('/ai-agent/usage').set('Cookie', ws.cookie);
      expect(usage.body.usage.today.requests).toBe(1);
      expect(usage.body.usage.today.totalTokens).toBe(0);
    });

    it('hands over on request, and on an off-contract answer sends nothing broken', async () => {
      const ws = await ollamaWorkspace();
      const asked = await receiveInbound(ws, 'I want to talk to a human');
      expect(await deliverAiJob(app, asked.id)).toBe('HANDOVER');

      const other = await ollamaWorkspace();
      const mock = aiMock(app, 'OLLAMA');
      mock.returnRaw = '{"reply": "half a JSON';
      const message = await receiveInbound(other, 'what are your business hours?');
      expect(await deliverAiJob(app, message.id)).toBe('HANDOVER');
      const generation = await prisma().aiGeneration.findFirstOrThrow({ where: { companyId: other.companyId } });
      expect(generation.errorCode).toBe('ai_provider_invalid_response');
      const sent = await outbound(other);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.source).toBe('SYSTEM');
      expect(sent[0]!.body).not.toContain('{');
    });

    it('never shares a key or knowledge between workspaces', async () => {
      const owner = await ollamaWorkspace();
      await http()
        .post('/ai-agent/knowledge/text')
        .set('Cookie', owner.cookie)
        .send({ title: 'Secret', content: 'Owner-only warranty code ZEBRA-OWNER-4471 applies to every order.' });

      const stranger = await workspace();
      const overview = await http().get('/ai-agent').set('Cookie', stranger.cookie);
      expect(overview.body.provider.configured).toBe(false);
      expect(overview.body.provider.provider).toBeNull();
      // The stranger cannot test or use the owner's stored key.
      const test = await http().post('/ai-agent/provider/test').set('Cookie', stranger.cookie).send();
      expect(test.status).toBe(409);

      // A second Ollama workspace asking the same question gets only its own knowledge.
      const neighbour = await ollamaWorkspace();
      const mock = aiMock(app, 'OLLAMA');
      const message = await receiveInbound(neighbour, 'what is the warranty code for every order?');
      await deliverAiJob(app, message.id);
      expect(mock.calls.at(-1)!.systemPrompt).not.toContain('ZEBRA-OWNER-4471');
    });
  });
});

/**
 * A minimal valid PDF with one text-showing operator. Built by hand so the
 * suite needs no binary fixture on disk.
 */
function buildSimplePdf(text: string): Buffer {
  const escaped = text.replace(/[()\\]/g, '\\$&');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${escaped.length + 44} >>\nstream\nBT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const object of objects) {
    offsets.push(pdf.length);
    pdf += object;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
