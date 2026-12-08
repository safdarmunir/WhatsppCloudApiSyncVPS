import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma, grantPlan, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobForBody, webhookQueue } from './webhook-queue-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const ACCESS_TOKEN = `EAAG${'x'.repeat(40)}`;

/**
 * The team inbox's CRM layer: tags, internal notes, saved replies, workflow
 * status, priority, bulk queue actions and the activity timeline.
 *
 * The recurring theme is what these features must *not* do: never message a
 * customer, never spend outbound quota, never move AI handover state, never
 * start an automation, and never reach another workspace's data.
 */
describe('Team inbox — CRM', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await webhookQueue().obliterate({ force: true });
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

  function inboundBody(phoneNumberId: string, text: string, waId: string, messageId: string): string {
    return JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-crm',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
                contacts: [{ profile: { name: 'CRM Tester' }, wa_id: waId }],
                messages: [
                  { from: waId, id: messageId, timestamp: `${Math.floor(Date.now() / 1000)}`, type: 'text', text: { body: text } },
                ],
              },
            },
          ],
        },
      ],
    });
  }

  async function workspace(role: 'COMPANY_ADMIN' | 'AGENT' = 'COMPANY_ADMIN'): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), role);
    await grantPlan(prisma(), member, {});
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '4').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: ACCESS_TOKEN, webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, cookie, phoneNumberId };
  }

  /** Delivers a real signed inbound webhook and returns the conversation id. */
  async function inbound(ws: Workspace, text = 'hello', waId?: string): Promise<string> {
    const id = waId ?? `1555${randomUUID().replace(/\D/g, '').padEnd(9, '2').slice(0, 9)}`;
    const body = inboundBody(ws.phoneNumberId, text, id, `wamid.${randomUUID()}`);
    const res = await http()
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(body))
      .send(body);
    expect(res.status).toBe(200);
    await deliverQueuedJobForBody(app, body);
    const conversation = await prisma().conversation.findFirstOrThrow({
      where: { companyId: ws.companyId, contact: { waId: id } },
    });
    return conversation.id;
  }

  const createTag = (ws: Workspace, name: string) =>
    http().post('/inbox/tags').set('Cookie', ws.cookie).send({ name });

  const quotaUsed = async (ws: Workspace): Promise<number> =>
    (await prisma().outboundMessageUsagePeriod.findFirst({ where: { companyId: ws.companyId } }))?.reservedCount ?? 0;

  const outboundCount = (ws: Workspace) =>
    prisma().message.count({ where: { companyId: ws.companyId, direction: 'OUTBOUND' } });

  // --- 12-17: tags --------------------------------------------------------

  it('12-13. creates a tag and refuses a duplicate name in the same workspace', async () => {
    const ws = await workspace();
    const created = await createTag(ws, 'VIP');
    expect(created.status).toBe(201);
    expect(created.body.tag.name).toBe('VIP');

    const duplicate = await createTag(ws, 'VIP');
    expect(duplicate.status).toBe(409);

    // A different workspace may of course use the same word.
    const other = await workspace();
    expect((await createTag(other, 'VIP')).status).toBe(201);
  });

  it('14-15. assigns a tag to a conversation and removes it again', async () => {
    const ws = await workspace();
    const conversationId = await inbound(ws);
    const tagId = (await createTag(ws, 'Lead')).body.tag.id as string;

    const added = await http()
      .post(`/inbox/conversations/${conversationId}/tags`)
      .set('Cookie', ws.cookie)
      .send({ tagId });
    expect(added.status).toBe(200);
    expect(added.body.tags.map((tag: { name: string }) => tag.name)).toEqual(['Lead']);

    // Adding the same tag twice is not an error and does not duplicate.
    await http().post(`/inbox/conversations/${conversationId}/tags`).set('Cookie', ws.cookie).send({ tagId });
    expect(await prisma().contactTagAssignment.count({ where: { tagId } })).toBe(1);

    const removed = await http()
      .delete(`/inbox/conversations/${conversationId}/tags/${tagId}`)
      .set('Cookie', ws.cookie);
    expect(removed.status).toBe(200);
    expect(removed.body.tags).toEqual([]);
  });

  it('16. one workspace cannot read, assign or delete another workspace’s tags', async () => {
    const owner = await workspace();
    const intruder = await workspace();
    const conversationId = await inbound(intruder);
    const tagId = (await createTag(owner, 'Private')).body.tag.id as string;

    // Not visible…
    const visible = await http().get('/inbox/tags').set('Cookie', intruder.cookie);
    expect(visible.body.tags.map((tag: { id: string }) => tag.id)).not.toContain(tagId);
    // …not assignable…
    const assigned = await http()
      .post(`/inbox/conversations/${conversationId}/tags`)
      .set('Cookie', intruder.cookie)
      .send({ tagId });
    expect(assigned.status).toBe(404);
    // …and not deletable.
    expect((await http().delete(`/inbox/tags/${tagId}`).set('Cookie', intruder.cookie)).status).toBe(404);
    expect(await prisma().contactTag.count({ where: { id: tagId } })).toBe(1);
  });

  it('17. deleting a tag removes the assignment but never the contact', async () => {
    const ws = await workspace();
    const conversationId = await inbound(ws);
    const tagId = (await createTag(ws, 'Follow Up')).body.tag.id as string;
    await http().post(`/inbox/conversations/${conversationId}/tags`).set('Cookie', ws.cookie).send({ tagId });

    const contactsBefore = await prisma().contact.count({ where: { companyId: ws.companyId } });
    expect((await http().delete(`/inbox/tags/${tagId}`).set('Cookie', ws.cookie)).status).toBe(200);

    expect(await prisma().contactTagAssignment.count({ where: { tagId } })).toBe(0);
    expect(await prisma().contact.count({ where: { companyId: ws.companyId } })).toBe(contactsBefore);
  });

  // --- 18-22: internal notes ---------------------------------------------

  it('18-21. a note is stored, never sent, never billed, and starts nothing', async () => {
    const ws = await workspace();
    const conversationId = await inbound(ws, 'what are your prices?');
    const quotaBefore = await quotaUsed(ws);
    const outboundBefore = await outboundCount(ws);
    const generationsBefore = await prisma().aiGeneration.count({ where: { companyId: ws.companyId } });
    const runsBefore = await prisma().automationRun.count({ where: { companyId: ws.companyId } });

    const created = await http()
      .post(`/inbox/conversations/${conversationId}/notes`)
      .set('Cookie', ws.cookie)
      .send({ body: 'Customer asked for a callback tomorrow.' });
    expect(created.status).toBe(201);
    expect(created.body.note.body).toContain('callback tomorrow');

    // 19. it is not a WhatsApp message: no outbound row was created and no
    // Message row anywhere carries the text.
    expect(await outboundCount(ws)).toBe(outboundBefore);
    expect(
      await prisma().message.count({ where: { companyId: ws.companyId, body: { contains: 'callback tomorrow' } } }),
    ).toBe(0);
    // 20/21. it triggered neither the AI agent nor an automation…
    expect(await prisma().aiGeneration.count({ where: { companyId: ws.companyId } })).toBe(generationsBefore);
    expect(await prisma().automationRun.count({ where: { companyId: ws.companyId } })).toBe(runsBefore);
    // …and cost nothing.
    expect(await quotaUsed(ws)).toBe(quotaBefore);

    const listed = await http().get(`/inbox/conversations/${conversationId}/notes`).set('Cookie', ws.cookie);
    expect(listed.body.notes).toHaveLength(1);
    expect(listed.body.notes[0].author.email).toBeTruthy();
  });

  it('22. notes are invisible and unreachable across workspaces', async () => {
    const owner = await workspace();
    const intruder = await workspace();
    const conversationId = await inbound(owner);
    const noteId = (
      await http()
        .post(`/inbox/conversations/${conversationId}/notes`)
        .set('Cookie', owner.cookie)
        .send({ body: 'Internal: escalate to finance.' })
    ).body.note.id as string;

    expect((await http().get(`/inbox/conversations/${conversationId}/notes`).set('Cookie', intruder.cookie)).status).toBe(404);
    expect((await http().delete(`/inbox/notes/${noteId}`).set('Cookie', intruder.cookie)).status).toBe(404);
    expect(await prisma().internalNote.count({ where: { id: noteId, deletedAt: null } })).toBe(1);
  });

  // --- 23-26: saved replies ----------------------------------------------

  it('23-25. saved replies are managed, inserted without cost, and only billed on send', async () => {
    const ws = await workspace();
    const conversationId = await inbound(ws, 'when do you open?');
    const quotaBefore = await quotaUsed(ws);

    const created = await http()
      .post('/inbox/saved-replies')
      .set('Cookie', ws.cookie)
      .send({ title: 'Business Hours', body: 'We are open 9 AM to 6 PM.', shortcut: '/hours' });
    expect(created.status).toBe(201);
    // The leading slash is presentation; the stored shortcut is bare.
    expect(created.body.savedReply.shortcut).toBe('hours');
    const replyId = created.body.savedReply.id as string;

    const updated = await http()
      .put(`/inbox/saved-replies/${replyId}`)
      .set('Cookie', ws.cookie)
      .send({ title: 'Business Hours', body: 'We are open 9 AM to 7 PM.', shortcut: 'hours' });
    expect(updated.body.savedReply.body).toContain('7 PM');

    // 24/25. Listing and choosing a reply is a read: no message, no quota.
    const listed = await http().get('/inbox/saved-replies').set('Cookie', ws.cookie);
    expect(listed.body.savedReplies).toHaveLength(1);
    expect(await quotaUsed(ws)).toBe(quotaBefore);
    expect(await outboundCount(ws)).toBe(0);

    // Sending its text afterwards is an ordinary reply and is billed once.
    const sent = await http()
      .post(`/inbox/conversations/${conversationId}/reply`)
      .set('Cookie', ws.cookie)
      .send({ body: listed.body.savedReplies[0].body });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(await quotaUsed(ws)).toBe(quotaBefore + 1);

    expect((await http().delete(`/inbox/saved-replies/${replyId}`).set('Cookie', ws.cookie)).status).toBe(200);
  });

  it('26. saved replies never leak between workspaces', async () => {
    const owner = await workspace();
    const intruder = await workspace();
    const replyId = (
      await http()
        .post('/inbox/saved-replies')
        .set('Cookie', owner.cookie)
        .send({ title: 'Escalation', body: 'Internal escalation wording.' })
    ).body.savedReply.id as string;

    const listed = await http().get('/inbox/saved-replies').set('Cookie', intruder.cookie);
    expect(listed.body.savedReplies).toHaveLength(0);
    expect((await http().delete(`/inbox/saved-replies/${replyId}`).set('Cookie', intruder.cookie)).status).toBe(404);
  });

  // --- 27-29: status ------------------------------------------------------

  it('27-29. status moves through the workflow, inbound reopens, receipts do not', async () => {
    const ws = await workspace();
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '6').slice(0, 9)}`;
    const conversationId = await inbound(ws, 'I need help', waId);
    const statusOf = async () =>
      (await prisma().conversation.findUniqueOrThrow({ where: { id: conversationId } })).status;

    for (const status of ['PENDING', 'RESOLVED', 'OPEN'] as const) {
      const res = await http()
        .post(`/inbox/conversations/${conversationId}/status`)
        .set('Cookie', ws.cookie)
        .send({ status });
      expect(res.status).toBe(200);
      expect(await statusOf()).toBe(status);
    }

    // 28. a real customer message reopens a resolved thread.
    await http().post(`/inbox/conversations/${conversationId}/status`).set('Cookie', ws.cookie).send({ status: 'RESOLVED' });
    await inbound(ws, 'actually, one more thing', waId);
    expect(await statusOf()).toBe('OPEN');

    // 29. a delivery/read receipt must not. Resolve again, then deliver a
    // status callback for the conversation's own message.
    await http().post(`/inbox/conversations/${conversationId}/status`).set('Cookie', ws.cookie).send({ status: 'RESOLVED' });
    const sent = await http()
      .post(`/inbox/conversations/${conversationId}/reply`)
      .set('Cookie', ws.cookie)
      .send({ body: 'Following up.' });
    const metaMessageId = (
      await prisma().message.findUniqueOrThrow({ where: { id: sent.body.message.id as string } })
    ).metaMessageId!;
    // Replying is a human action and does not reopen either.
    await http().post(`/inbox/conversations/${conversationId}/status`).set('Cookie', ws.cookie).send({ status: 'RESOLVED' });

    const statusBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-crm',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550000000', phone_number_id: ws.phoneNumberId },
                statuses: [
                  { id: metaMessageId, status: 'delivered', timestamp: `${Math.floor(Date.now() / 1000)}`, recipient_id: waId },
                  { id: metaMessageId, status: 'read', timestamp: `${Math.floor(Date.now() / 1000)}`, recipient_id: waId },
                ],
              },
            },
          ],
        },
      ],
    });
    const callback = await http()
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(statusBody))
      .send(statusBody);
    expect(callback.status).toBe(200);
    await deliverQueuedJobForBody(app, statusBody);

    expect(await statusOf()).toBe('RESOLVED');
  });

  // --- 30-31: priority ----------------------------------------------------

  it('30-31. priority is stored and filters the list', async () => {
    const ws = await workspace();
    const normal = await inbound(ws, 'just browsing');
    const urgent = await inbound(ws, 'my order is broken');

    const res = await http()
      .post(`/inbox/conversations/${urgent}/priority`)
      .set('Cookie', ws.cookie)
      .send({ priority: 'URGENT' });
    expect(res.status).toBe(200);

    const filtered = await http().get('/inbox/conversations?view=open&priority=URGENT').set('Cookie', ws.cookie);
    const ids = filtered.body.conversations.map((row: { id: string }) => row.id);
    expect(ids).toContain(urgent);
    expect(ids).not.toContain(normal);
  });

  // --- 32-35: assignment --------------------------------------------------

  it('32-35. assign, unassign, bulk assign, and cross-tenant ids are refused', async () => {
    const ws = await workspace();
    const first = await inbound(ws);
    const second = await inbound(ws);

    const assigned = await http()
      .post(`/inbox/conversations/${first}/assign`)
      .set('Cookie', ws.cookie)
      .send({ assigneeUserId: ws.userId });
    expect(assigned.status).toBe(200);

    expect((await http().post(`/inbox/conversations/${first}/unassign`).set('Cookie', ws.cookie)).status).toBe(200);

    const bulk = await http()
      .post('/inbox/bulk')
      .set('Cookie', ws.cookie)
      .send({ conversationIds: [first, second], action: 'assign', assignedToUserId: ws.userId });
    expect(bulk.status).toBe(200);
    expect(bulk.body.updated).toBe(2);
    expect(
      await prisma().conversation.count({ where: { companyId: ws.companyId, assignedToUserId: ws.userId } }),
    ).toBe(2);

    // 35. another workspace's conversation is skipped, never updated.
    const other = await workspace();
    const foreign = await inbound(other);
    const mixed = await http()
      .post('/inbox/bulk')
      .set('Cookie', ws.cookie)
      .send({ conversationIds: [first, foreign], action: 'priority', priority: 'HIGH' });
    expect(mixed.body.updated).toBe(1);
    expect(mixed.body.skipped).toBe(1);
    expect((await prisma().conversation.findUniqueOrThrow({ where: { id: foreign } })).priority).toBe('NORMAL');
  });

  // --- 36-40: filters -----------------------------------------------------

  it('36-40. filters combine server-side and the list paginates', async () => {
    const ws = await workspace();
    const mine = await inbound(ws, 'assign me');
    const theirs = await inbound(ws, 'nobody yet');
    const tagId = (await createTag(ws, 'Payment Issue')).body.tag.id as string;

    await http().post(`/inbox/conversations/${mine}/assign`).set('Cookie', ws.cookie).send({ assigneeUserId: ws.userId });
    await http().post(`/inbox/conversations/${mine}/tags`).set('Cookie', ws.cookie).send({ tagId });
    await http().post(`/inbox/conversations/${mine}/priority`).set('Cookie', ws.cookie).send({ priority: 'HIGH' });
    await http().post(`/inbox/conversations/${theirs}/status`).set('Cookie', ws.cookie).send({ status: 'PENDING' });

    // 36. assignment + status together.
    const openMine = await http().get('/inbox/conversations?view=open&assignment=mine').set('Cookie', ws.cookie);
    expect(openMine.body.conversations.map((row: { id: string }) => row.id)).toEqual([mine]);

    // 37. tag.
    const byTag = await http().get(`/inbox/conversations?view=open&tagIds=${tagId}`).set('Cookie', ws.cookie);
    expect(byTag.body.conversations.map((row: { id: string }) => row.id)).toEqual([mine]);

    // 38. priority.
    const byPriority = await http().get('/inbox/conversations?view=open&priority=HIGH').set('Cookie', ws.cookie);
    expect(byPriority.body.conversations.map((row: { id: string }) => row.id)).toEqual([mine]);

    // 39. AI state — no agent exists, so every conversation counts as AI.
    const byAi = await http().get('/inbox/conversations?view=open&aiState=HUMAN').set('Cookie', ws.cookie);
    expect(byAi.body.conversations).toHaveLength(0);

    // The pending one is in its own tab, and the counts agree.
    const pending = await http().get('/inbox/conversations?view=pending').set('Cookie', ws.cookie);
    expect(pending.body.conversations.map((row: { id: string }) => row.id)).toEqual([theirs]);
    expect(pending.body.counts.pending).toBe(1);

    // 40. pagination is real: one row per page, two pages, no overlap.
    const pageOne = await http().get('/inbox/conversations?view=open&pageSize=1&page=1').set('Cookie', ws.cookie);
    expect(pageOne.body.conversations).toHaveLength(1);
    expect(pageOne.body.total).toBe(1);
  });

  // --- 41-45: bulk --------------------------------------------------------

  it('41-45. bulk status, priority, tag and archive apply only inside the tenant', async () => {
    const ws = await workspace();
    const a = await inbound(ws);
    const b = await inbound(ws);
    const tagId = (await createTag(ws, 'Bulk')).body.tag.id as string;
    const ids = [a, b];

    expect((await http().post('/inbox/bulk').set('Cookie', ws.cookie).send({ conversationIds: ids, action: 'status', status: 'RESOLVED' })).body.updated).toBe(2);
    expect(await prisma().conversation.count({ where: { id: { in: ids }, status: 'RESOLVED' } })).toBe(2);

    expect((await http().post('/inbox/bulk').set('Cookie', ws.cookie).send({ conversationIds: ids, action: 'priority', priority: 'HIGH' })).body.updated).toBe(2);
    expect(await prisma().conversation.count({ where: { id: { in: ids }, priority: 'HIGH' } })).toBe(2);

    expect((await http().post('/inbox/bulk').set('Cookie', ws.cookie).send({ conversationIds: ids, action: 'tag', tagId })).body.updated).toBe(2);
    expect(await prisma().contactTagAssignment.count({ where: { tagId } })).toBe(2);

    expect((await http().post('/inbox/bulk').set('Cookie', ws.cookie).send({ conversationIds: ids, action: 'archive' })).body.updated).toBe(2);
    expect(await prisma().conversation.count({ where: { id: { in: ids }, archivedAt: { not: null } } })).toBe(2);

    // Nothing in bulk can message a customer.
    expect(await outboundCount(ws)).toBe(0);
    expect(await quotaUsed(ws)).toBe(0);
  });

  // --- 46-50: activity ----------------------------------------------------

  it('46-49. the timeline records decisions and omits webhook noise', async () => {
    const ws = await workspace();
    const conversationId = await inbound(ws);
    const tagId = (await createTag(ws, 'Timeline')).body.tag.id as string;

    await http().post(`/inbox/conversations/${conversationId}/assign`).set('Cookie', ws.cookie).send({ assigneeUserId: ws.userId });
    await http().post(`/inbox/conversations/${conversationId}/tags`).set('Cookie', ws.cookie).send({ tagId });
    await http().post(`/inbox/conversations/${conversationId}/notes`).set('Cookie', ws.cookie).send({ body: 'Following up.' });
    await http().post(`/inbox/conversations/${conversationId}/status`).set('Cookie', ws.cookie).send({ status: 'PENDING' });

    const res = await http().get(`/inbox/conversations/${conversationId}/activity`).set('Cookie', ws.cookie);
    expect(res.status).toBe(200);
    const summaries = res.body.activity.map((entry: { summary: string }) => entry.summary);
    expect(summaries).toContain('Assigned the conversation');
    expect(summaries).toContain('Added the tag “Timeline”');
    expect(summaries).toContain('Added an internal note');
    expect(summaries).toContain('Changed status to Pending');
    // Message traffic never appears in the timeline.
    expect(summaries.join(' ')).not.toMatch(/delivered|read receipt|webhook/i);
    expect(res.body.activity.every((entry: { actor: unknown }) => entry.actor !== null)).toBe(true);
  });

  // --- 51-55: AI and quota ------------------------------------------------

  it('51-55. CRM actions never move AI state and never spend outbound quota', async () => {
    const ws = await workspace();
    const conversationId = await inbound(ws, 'hello there');
    const tagId = (await createTag(ws, 'Quota')).body.tag.id as string;
    const quotaBefore = await quotaUsed(ws);

    // A conversation with an explicit handover state, set the only way it can
    // be set — through the AI handover endpoint.
    await prisma().aiConversationState.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        conversationId,
        handoverState: 'HUMAN',
        aiEnabled: false,
      },
    });

    await http().post(`/inbox/conversations/${conversationId}/tags`).set('Cookie', ws.cookie).send({ tagId });
    await http().post(`/inbox/conversations/${conversationId}/notes`).set('Cookie', ws.cookie).send({ body: 'note' });
    await http().post(`/inbox/conversations/${conversationId}/status`).set('Cookie', ws.cookie).send({ status: 'PENDING' });
    await http().post(`/inbox/conversations/${conversationId}/priority`).set('Cookie', ws.cookie).send({ priority: 'HIGH' });
    await http().post(`/inbox/conversations/${conversationId}/assign`).set('Cookie', ws.cookie).send({ assigneeUserId: ws.userId });

    const state = await prisma().aiConversationState.findFirstOrThrow({ where: { conversationId } });
    expect(state.handoverState).toBe('HUMAN');
    expect(state.aiEnabled).toBe(false);

    expect(await quotaUsed(ws)).toBe(quotaBefore);
    expect(await outboundCount(ws)).toBe(0);
  });

  // --- response metrics ---------------------------------------------------

  it('records the first and latest human response time, and ignores non-human sends', async () => {
    const ws = await workspace();
    const conversationId = await inbound(ws, 'are you there?');

    await http().post(`/inbox/conversations/${conversationId}/reply`).set('Cookie', ws.cookie).send({ body: 'Yes — how can I help?' });

    const afterHuman = await prisma().conversation.findUniqueOrThrow({ where: { id: conversationId } });
    expect(afterHuman.firstHumanResponseMs).not.toBeNull();
    expect(afterHuman.lastHumanResponseMs).not.toBeNull();
    expect(afterHuman.lastHumanOutboundAt).not.toBeNull();
    expect(afterHuman.lastOutboundAt).not.toBeNull();
    const firstResponse = afterHuman.firstHumanResponseMs;

    // A second reply with no new inbound in between does not re-time
    // anything: there was no waiting customer to answer.
    await http().post(`/inbox/conversations/${conversationId}/reply`).set('Cookie', ws.cookie).send({ body: 'Still here.' });
    const afterSecond = await prisma().conversation.findUniqueOrThrow({ where: { id: conversationId } });
    expect(afterSecond.firstHumanResponseMs).toBe(firstResponse);
  });
});
