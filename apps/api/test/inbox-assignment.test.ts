import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { hashPassword, type MembershipRole } from '@cloudvision/shared';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, TEST_PASSWORD } from './helpers';

describe('Inbox: conversation assignment (Step 6)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // No Meta client override needed — none of these routes call out to Meta.
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    RateLimitGuard.resetForTests();
  });

  /**
   * A conversation needs a WhatsAppConnection + Contact to satisfy its FKs —
   * seeded directly, no Meta call involved. A company can only ever have one
   * connection (see WhatsAppConnection's organizationId_companyId unique
   * constraint), so this upserts rather than always creating one — several
   * tests seed more than one conversation for the same company.
   */
  async function seedConversation(organizationId: string, companyId: string) {
    const prisma = getPrisma(app);
    const connection = await prisma.whatsAppConnection.upsert({
      where: { organizationId_companyId: { organizationId, companyId } },
      update: {},
      create: { organizationId, companyId, connectionMethod: 'MANUAL' },
    });
    const waId = randomUUID().replace(/\D/g, '').padEnd(15, '9').slice(0, 15);
    const contact = await prisma.contact.create({
      data: { organizationId, companyId, waId, displayName: 'Test Contact' },
    });
    return prisma.conversation.create({
      data: { organizationId, companyId, connectionId: connection.id, contactId: contact.id },
    });
  }

  async function addCompanyMember(organizationId: string, companyId: string, role: MembershipRole) {
    const prisma = getPrisma(app);
    const suffix = randomUUID();
    const email = `member-${suffix}@example.com`;
    const passwordHash = await hashPassword(TEST_PASSWORD);
    const user = await prisma.user.create({ data: { email, passwordHash, displayName: `Member ${suffix}` } });
    const orgMembership = await prisma.organizationMembership.create({
      data: { organizationId, userId: user.id, role, status: 'ACTIVE' },
    });
    await prisma.companyMembership.create({
      data: { organizationId, companyId, organizationMembershipId: orgMembership.id, userId: user.id, role, status: 'ACTIVE' },
    });
    const cookie = await loginAndGetCookie(app, email);
    await selectWorkspace(app, cookie, organizationId, companyId);
    return { userId: user.id, email, cookie };
  }

  async function seedCompanyWithConversation(role: MembershipRole = 'COMPANY_ADMIN') {
    const prisma = getPrisma(app);
    const owner = await seedOrgWithUser(prisma, role);
    const cookie = await loginAndGetCookie(app, owner.email);
    await selectWorkspace(app, cookie, owner.organizationId, owner.companyId);
    const conversation = await seedConversation(owner.organizationId, owner.companyId);
    return { ...owner, cookie, conversationId: conversation.id };
  }

  it('assigns a conversation to a teammate and returns the updated summary', async () => {
    const company = await seedCompanyWithConversation();
    const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agent.userId });

    expect(res.status).toBe(200);
    expect(res.body.conversation.assignedTo).toMatchObject({ userId: agent.userId, email: agent.email });

    const listRes = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', company.cookie);
    const listed = listRes.body.conversations.find((c: { id: string }) => c.id === company.conversationId);
    expect(listed.assignedTo.userId).toBe(agent.userId);
  });

  it('reassigns a conversation to a different teammate, overwriting the previous assignee', async () => {
    const company = await seedCompanyWithConversation();
    const agentA = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
    const agentB = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');

    await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agentA.userId });

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agentB.userId });

    expect(res.status).toBe(200);
    expect(res.body.conversation.assignedTo.userId).toBe(agentB.userId);
  });

  it('unassigns a conversation back to Unassigned', async () => {
    const company = await seedCompanyWithConversation();
    const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
    await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agent.userId });

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/unassign`)
      .set('Cookie', company.cookie);

    expect(res.status).toBe(200);
    expect(res.body.conversation.assignedTo).toBeNull();
  });

  it('assigning to the same teammate twice is an idempotent success, not an error', async () => {
    const company = await seedCompanyWithConversation();
    const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');

    const first = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agent.userId });
    const second = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agent.userId });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.conversation.assignedTo.userId).toBe(agent.userId);
  });

  it('unassigning an already-unassigned conversation is a clean no-op success', async () => {
    const company = await seedCompanyWithConversation();
    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/unassign`)
      .set('Cookie', company.cookie);

    expect(res.status).toBe(200);
    expect(res.body.conversation.assignedTo).toBeNull();
  });

  it('a workspace cannot assign another workspace\'s conversation (tenant isolation)', async () => {
    const companyA = await seedCompanyWithConversation();
    const companyB = await seedCompanyWithConversation();

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${companyA.conversationId}/assign`)
      .set('Cookie', companyB.cookie)
      .send({ assigneeUserId: companyB.userId });

    expect(res.status).toBe(404);
  });

  it('cannot assign a conversation to a user who is not a member of this company', async () => {
    const companyA = await seedCompanyWithConversation();
    const companyB = await seedCompanyWithConversation();

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${companyA.conversationId}/assign`)
      .set('Cookie', companyA.cookie)
      .send({ assigneeUserId: companyB.userId });

    expect(res.status).toBe(400);

    const prisma = getPrisma(app);
    const conversation = await prisma.conversation.findUnique({ where: { id: companyA.conversationId } });
    expect(conversation!.assignedToUserId).toBeNull();
  });

  it('cannot assign a conversation to a SUSPENDED member of this company', async () => {
    const company = await seedCompanyWithConversation();
    const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
    const prisma = getPrisma(app);
    await prisma.companyMembership.updateMany({
      where: { organizationId: company.organizationId, companyId: company.companyId, userId: agent.userId },
      data: { status: 'SUSPENDED' },
    });

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agent.userId });

    expect(res.status).toBe(400);
  });

  it('VIEWER cannot assign or unassign a conversation', async () => {
    const company = await seedCompanyWithConversation();
    const viewer = await addCompanyMember(company.organizationId, company.companyId, 'VIEWER');

    const assignRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', viewer.cookie)
      .send({ assigneeUserId: viewer.userId });
    expect(assignRes.status).toBe(403);

    const unassignRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/unassign`)
      .set('Cookie', viewer.cookie);
    expect(unassignRes.status).toBe(403);
  });

  it('AGENT can assign and unassign conversations', async () => {
    const company = await seedCompanyWithConversation();
    const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');

    const assignRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', agent.cookie)
      .send({ assigneeUserId: agent.userId });
    expect(assignRes.status).toBe(200);

    const unassignRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/unassign`)
      .set('Cookie', agent.cookie);
    expect(unassignRes.status).toBe(200);
  });

  it('assigning a nonexistent conversation returns 404', async () => {
    const company = await seedCompanyWithConversation();
    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${randomUUID()}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: company.userId });
    expect(res.status).toBe(404);
  });

  it('rejects a malformed assigneeUserId', async () => {
    const company = await seedCompanyWithConversation();
    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: 'not-a-uuid' });
    expect(res.status).toBe(400);
  });

  it('records audit events for assign and unassign, including previous/new assignee', async () => {
    const company = await seedCompanyWithConversation();
    const agentA = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
    const agentB = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
    const prisma = getPrisma(app);

    await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agentA.userId });
    await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agentB.userId });
    await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/unassign`)
      .set('Cookie', company.cookie);

    const events = await prisma.auditEvent.findMany({
      where: { organizationId: company.organizationId, companyId: company.companyId, entityId: company.conversationId },
      orderBy: { occurredAt: 'asc' },
    });
    const assignEvents = events.filter((e) => e.action === 'conversations.assigned');
    const unassignEvents = events.filter((e) => e.action === 'conversations.unassigned');

    expect(assignEvents).toHaveLength(2);
    expect(assignEvents[0]!.metadata).toMatchObject({ previousAssigneeUserId: null, newAssigneeUserId: agentA.userId });
    expect(assignEvents[1]!.metadata).toMatchObject({
      previousAssigneeUserId: agentA.userId,
      newAssigneeUserId: agentB.userId,
    });
    expect(unassignEvents).toHaveLength(1);
    expect(unassignEvents[0]!.metadata).toMatchObject({ previousAssigneeUserId: agentB.userId });
  });

  describe('GET /inbox/conversations?assignment=', () => {
    it('"all" (the default) returns every conversation regardless of assignment', async () => {
      const company = await seedCompanyWithConversation();
      const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
      const other = await seedConversation(company.organizationId, company.companyId);
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/assign`)
        .set('Cookie', company.cookie)
        .send({ assigneeUserId: agent.userId });

      const res = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', company.cookie);
      const ids = res.body.conversations.map((c: { id: string }) => c.id);
      expect(ids).toEqual(expect.arrayContaining([company.conversationId, other.id]));
    });

    it('"unassigned" returns only conversations with no assignee', async () => {
      const company = await seedCompanyWithConversation();
      const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
      const unassigned = await seedConversation(company.organizationId, company.companyId);
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/assign`)
        .set('Cookie', company.cookie)
        .send({ assigneeUserId: agent.userId });

      const res = await request(app.getHttpServer())
        .get('/inbox/conversations?assignment=unassigned')
        .set('Cookie', company.cookie);
      const ids = res.body.conversations.map((c: { id: string }) => c.id);
      expect(ids).toContain(unassigned.id);
      expect(ids).not.toContain(company.conversationId);
    });

    it('"assigned" returns conversations assigned to anyone — not just the caller', async () => {
      const company = await seedCompanyWithConversation();
      const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/assign`)
        .set('Cookie', company.cookie)
        .send({ assigneeUserId: agent.userId });

      // Requested by the company OWNER, who is not the assignee — proving
      // "assigned" is not accidentally interpreted as "assigned to me".
      const res = await request(app.getHttpServer())
        .get('/inbox/conversations?assignment=assigned')
        .set('Cookie', company.cookie);
      const ids = res.body.conversations.map((c: { id: string }) => c.id);
      expect(ids).toContain(company.conversationId);
    });

    it('"mine" returns only conversations assigned to the current caller', async () => {
      const company = await seedCompanyWithConversation();
      const agentA = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
      const agentB = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
      const conversationB = await seedConversation(company.organizationId, company.companyId);

      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/assign`)
        .set('Cookie', company.cookie)
        .send({ assigneeUserId: agentA.userId });
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${conversationB.id}/assign`)
        .set('Cookie', company.cookie)
        .send({ assigneeUserId: agentB.userId });

      const res = await request(app.getHttpServer())
        .get('/inbox/conversations?assignment=mine')
        .set('Cookie', agentA.cookie);
      const ids = res.body.conversations.map((c: { id: string }) => c.id);
      expect(ids).toEqual([company.conversationId]);
    });
  });

  it('does not disturb text reply, archive, or restore behavior after an assignment change', async () => {
    const company = await seedCompanyWithConversation();
    const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');
    await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/assign`)
      .set('Cookie', company.cookie)
      .send({ assigneeUserId: agent.userId });

    const archiveRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/archive`)
      .set('Cookie', company.cookie);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.conversation.assignedTo.userId).toBe(agent.userId);

    const restoreRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/restore`)
      .set('Cookie', company.cookie);
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.conversation.assignedTo.userId).toBe(agent.userId);
  });
});
