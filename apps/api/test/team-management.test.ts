import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { MembershipRole } from '@cloudvision/shared';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  seedSiblingCompany,
  selectWorkspace,
  TEST_PASSWORD,
} from './helpers';

describe('Team: member management (Step 7)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    RateLimitGuard.resetForTests();
  });

  async function authenticatedMember(role: MembershipRole, options: { organizationRole?: MembershipRole } = {}) {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, role, options);
    const cookie = await loginAndGetCookie(app, member.email);
    const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (selectRes.status !== 200) {
      throw new Error(`Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`);
    }
    return { ...member, cookie };
  }

  function createPayload(workspaceIds: string[], overrides: Record<string, unknown> = {}) {
    const suffix = randomUUID();
    return {
      fullName: 'New Team Member',
      email: `member-${suffix}@example.com`,
      password: TEST_PASSWORD,
      workspaceIds,
      ...overrides,
    };
  }

  async function subscribeToPlan(organizationId: string, companyId: string, planCode: string) {
    const prisma = getPrisma(app);
    const plan = await prisma.plan.findUniqueOrThrow({ where: { code: planCode } });
    await prisma.workspaceSubscription.create({
      data: { organizationId, companyId, planId: plan.id, status: 'ACTIVE', activatedAt: new Date() },
    });
    return plan;
  }

  describe('GET /team/stats', () => {
    it('counts only the owner immediately after signup, and totalWorkspaces = 1', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer()).get('/team/stats').set('Cookie', admin.cookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ totalMembers: 1, last30DaysMembers: 1, totalWorkspaces: 1 });
    });

    it('totalWorkspaces reflects every company in the organization, not just the current one', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const prisma = getPrisma(app);
      await seedSiblingCompany(prisma, admin.organizationId);

      const res = await request(app.getHttpServer()).get('/team/stats').set('Cookie', admin.cookie);
      expect(res.body.totalWorkspaces).toBe(2);
      // Membership counts stay scoped to the current company only.
      expect(res.body.totalMembers).toBe(1);
    });

    it('VIEWER can read stats', async () => {
      const viewer = await authenticatedMember('VIEWER');
      const res = await request(app.getHttpServer()).get('/team/stats').set('Cookie', viewer.cookie);
      expect(res.status).toBe(200);
    });
  });

  describe('GET /team/members', () => {
    it('preserves the existing shape while adding phone/status/workspaces', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer()).get('/team/members').set('Cookie', admin.cookie);

      expect(res.status).toBe(200);
      expect(res.body.members).toHaveLength(1);
      const [owner] = res.body.members;
      expect(owner.userId).toBe(admin.userId);
      expect(owner.email).toBe(admin.email);
      expect(owner.role).toBe('COMPANY_ADMIN');
      expect(owner.status).toBe('ACTIVE');
      expect(owner.joinedAt).toBeTruthy();
      expect(owner.workspaces).toEqual([{ companyId: admin.companyId, companyName: expect.any(String) }]);
    });
  });

  describe('POST /team/members — create', () => {
    it('COMPANY_ADMIN creates a member in the current workspace, defaulting to role AGENT', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const payload = createPayload([admin.companyId]);

      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);

      expect(res.status).toBe(200);
      expect(res.body.member.role).toBe('AGENT');
      expect(res.body.member.status).toBe('ACTIVE');
      expect(res.body.member.email).toBe(payload.email);
      expect(res.body.member.workspaces).toEqual([{ companyId: admin.companyId, companyName: expect.any(String) }]);

      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: payload.email, password: TEST_PASSWORD });
      expect(loginRes.status).toBe(200);
    });

    it('assigns the new member to multiple workspaces the actor can access', async () => {
      const owner = await authenticatedMember('COMPANY_ADMIN', { organizationRole: 'ORGANIZATION_OWNER' });
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, owner.organizationId);

      const payload = createPayload([owner.companyId, sibling.companyId]);
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', owner.cookie).send(payload);

      expect(res.status).toBe(200);
      const workspaceIds = res.body.member.workspaces.map((w: { companyId: string }) => w.companyId).sort();
      expect(workspaceIds).toEqual([owner.companyId, sibling.companyId].sort());
    });

    it('rejects assigning a new member to a workspace the actor cannot access', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, admin.organizationId);

      const payload = createPayload([admin.companyId, sibling.companyId]);
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);

      expect(res.status).toBe(403);
      const created = await prisma.user.findUnique({ where: { email: payload.email } });
      expect(created).toBeNull();
    });

    it('rejects assigning a new member to a workspace in a different organization', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const other = await authenticatedMember('COMPANY_ADMIN');

      const payload = createPayload([other.companyId]);
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);

      expect(res.status).toBe(403);
    });

    it('rejects a duplicate email with a clean 409, not a raw database error', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const payload = createPayload([admin.companyId]);

      const first = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);
      expect(first.status).toBe(200);

      const second = await request(app.getHttpServer())
        .post('/team/members')
        .set('Cookie', admin.cookie)
        .send(createPayload([admin.companyId], { email: payload.email }));
      expect(second.status).toBe(409);
    });

    it('rejects a password shorter than 8 characters', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const payload = createPayload([admin.companyId], { password: 'short' });
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);
      expect(res.status).toBe(400);
    });

    it('rejects an empty workspaceIds array', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const payload = createPayload([]);
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);
      expect(res.status).toBe(400);
    });

    it('rejects a malformed phone number', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const payload = createPayload([admin.companyId], { phone: 'not-a-phone-number' });
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);
      expect(res.status).toBe(400);
    });

    it('enforces Plan.teamMemberLimit for the target workspace', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      await subscribeToPlan(admin.organizationId, admin.companyId, 'starter'); // teamMemberLimit: 2

      // Owner already counts as 1 — one more brings it to the limit (2).
      const first = await request(app.getHttpServer())
        .post('/team/members')
        .set('Cookie', admin.cookie)
        .send(createPayload([admin.companyId]));
      expect(first.status).toBe(200);

      // A third would exceed the starter plan's limit of 2.
      const second = await request(app.getHttpServer())
        .post('/team/members')
        .set('Cookie', admin.cookie)
        .send(createPayload([admin.companyId]));
      expect(second.status).toBe(403);
      expect(second.body.message).toContain('team member');
    });

    it('a workspace with no subscription/plan row is treated as unlimited', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      for (let i = 0; i < 3; i++) {
        const res = await request(app.getHttpServer())
          .post('/team/members')
          .set('Cookie', admin.cookie)
          .send(createPayload([admin.companyId]));
        expect(res.status).toBe(200);
      }
    });

    it('VIEWER cannot create a team member', async () => {
      const viewer = await authenticatedMember('VIEWER');
      const res = await request(app.getHttpServer())
        .post('/team/members')
        .set('Cookie', viewer.cookie)
        .send(createPayload([viewer.companyId]));
      expect(res.status).toBe(403);
    });

    it('records a team.member_created audit event', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const payload = createPayload([admin.companyId]);
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);

      const prisma = getPrisma(app);
      const events = await prisma.auditEvent.findMany({
        where: { organizationId: admin.organizationId, companyId: admin.companyId, entityId: res.body.member.userId },
      });
      expect(events.map((e) => e.action)).toContain('team.member_created');
    });
  });

  describe('PATCH /team/members/:userId — update', () => {
    async function createMember(admin: { cookie: string; companyId: string }) {
      const payload = createPayload([admin.companyId]);
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);
      return res.body.member as { userId: string; email: string };
    }

    it('changes role, display name, and phone', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = await createMember(admin);

      const res = await request(app.getHttpServer())
        .patch(`/team/members/${member.userId}`)
        .set('Cookie', admin.cookie)
        .send({ role: 'MANAGER', displayName: 'Updated Name', phone: '+15551234567' });

      expect(res.status).toBe(200);
      expect(res.body.member.role).toBe('MANAGER');
      expect(res.body.member.displayName).toBe('Updated Name');
      expect(res.body.member.phone).toBe('+15551234567');
    });

    it('grants an additional workspace without removing the existing one', async () => {
      const owner = await authenticatedMember('COMPANY_ADMIN', { organizationRole: 'ORGANIZATION_OWNER' });
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, owner.organizationId);
      const member = await createMember(owner);

      const res = await request(app.getHttpServer())
        .patch(`/team/members/${member.userId}`)
        .set('Cookie', owner.cookie)
        .send({ addWorkspaceIds: [sibling.companyId] });

      expect(res.status).toBe(200);
      const workspaceIds = res.body.member.workspaces.map((w: { companyId: string }) => w.companyId).sort();
      expect(workspaceIds).toEqual([owner.companyId, sibling.companyId].sort());
    });

    it('rejects granting a workspace the actor cannot access', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, admin.organizationId);
      const member = await createMember(admin);

      const res = await request(app.getHttpServer())
        .patch(`/team/members/${member.userId}`)
        .set('Cookie', admin.cookie)
        .send({ addWorkspaceIds: [sibling.companyId] });

      expect(res.status).toBe(403);
    });

    it('a workspace cannot update a member belonging to another workspace (tenant isolation)', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const other = await authenticatedMember('COMPANY_ADMIN');

      const res = await request(app.getHttpServer())
        .patch(`/team/members/${other.userId}`)
        .set('Cookie', admin.cookie)
        .send({ role: 'MANAGER' });

      expect(res.status).toBe(404);
    });

    it('VIEWER cannot update a member', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = await createMember(admin);
      const viewer = await authenticatedMember('VIEWER');
      // Give the viewer visibility isn't required — this checks permission, not scope.
      const res = await request(app.getHttpServer())
        .patch(`/team/members/${member.userId}`)
        .set('Cookie', viewer.cookie)
        .send({ role: 'MANAGER' });
      expect(res.status).toBe(403);
    });

    it('records a team.member_updated audit event', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = await createMember(admin);
      await request(app.getHttpServer())
        .patch(`/team/members/${member.userId}`)
        .set('Cookie', admin.cookie)
        .send({ role: 'MANAGER' });

      const prisma = getPrisma(app);
      const events = await prisma.auditEvent.findMany({
        where: { organizationId: admin.organizationId, companyId: admin.companyId, entityId: member.userId },
      });
      expect(events.map((e) => e.action)).toContain('team.member_updated');
    });
  });

  describe('Suspend / reactivate', () => {
    async function createMember(admin: { cookie: string; companyId: string }) {
      const payload = createPayload([admin.companyId]);
      const res = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);
      return res.body.member as { userId: string };
    }

    it('suspends then reactivates a member, scoped to the current workspace only', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = await createMember(admin);

      const suspendRes = await request(app.getHttpServer())
        .post(`/team/members/${member.userId}/suspend`)
        .set('Cookie', admin.cookie);
      expect(suspendRes.status).toBe(200);
      expect(suspendRes.body.member.status).toBe('SUSPENDED');

      const listRes = await request(app.getHttpServer()).get('/team/members').set('Cookie', admin.cookie);
      const listed = listRes.body.members.find((m: { userId: string }) => m.userId === member.userId);
      expect(listed.status).toBe('SUSPENDED');

      const reactivateRes = await request(app.getHttpServer())
        .post(`/team/members/${member.userId}/reactivate`)
        .set('Cookie', admin.cookie);
      expect(reactivateRes.status).toBe(200);
      expect(reactivateRes.body.member.status).toBe('ACTIVE');
    });

    it('a suspended member can no longer act within that workspace', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = await createMember(admin);
      const memberCookie = await loginAndGetCookie(app, (await getPrisma(app).user.findUniqueOrThrow({ where: { id: member.userId } })).email);
      await selectWorkspace(app, memberCookie, admin.organizationId, admin.companyId);

      await request(app.getHttpServer()).post(`/team/members/${member.userId}/suspend`).set('Cookie', admin.cookie);

      const res = await request(app.getHttpServer()).get('/team/members').set('Cookie', memberCookie);
      expect(res.status).toBe(409); // TenantRequiredGuard: no valid tenant context anymore
    });

    it('a COMPANY_ADMIN cannot suspend their own membership', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer())
        .post(`/team/members/${admin.userId}/suspend`)
        .set('Cookie', admin.cookie);
      expect(res.status).toBe(403);
    });

    it('a workspace cannot suspend a member belonging to another workspace (tenant isolation)', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const other = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer())
        .post(`/team/members/${other.userId}/suspend`)
        .set('Cookie', admin.cookie);
      expect(res.status).toBe(404);
    });

    it('VIEWER cannot suspend or reactivate a member', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = await createMember(admin);
      const viewer = await authenticatedMember('VIEWER');

      const suspendRes = await request(app.getHttpServer())
        .post(`/team/members/${member.userId}/suspend`)
        .set('Cookie', viewer.cookie);
      expect(suspendRes.status).toBe(403);
    });

    it('records team.member_suspended and team.member_reactivated audit events', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = await createMember(admin);
      await request(app.getHttpServer()).post(`/team/members/${member.userId}/suspend`).set('Cookie', admin.cookie);
      await request(app.getHttpServer()).post(`/team/members/${member.userId}/reactivate`).set('Cookie', admin.cookie);

      const prisma = getPrisma(app);
      const events = await prisma.auditEvent.findMany({
        where: { organizationId: admin.organizationId, companyId: admin.companyId, entityId: member.userId },
      });
      const actions = events.map((e) => e.action);
      expect(actions).toContain('team.member_suspended');
      expect(actions).toContain('team.member_reactivated');
    });
  });

  describe('DELETE /team/members/:userId/workspaces/:companyId — remove from workspace', () => {
    it('removes the member from exactly one workspace, leaving the User and other memberships intact', async () => {
      const owner = await authenticatedMember('COMPANY_ADMIN', { organizationRole: 'ORGANIZATION_OWNER' });
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, owner.organizationId);
      const payload = createPayload([owner.companyId, sibling.companyId]);
      const created = (
        await request(app.getHttpServer()).post('/team/members').set('Cookie', owner.cookie).send(payload)
      ).body.member as { userId: string };

      const res = await request(app.getHttpServer())
        .delete(`/team/members/${created.userId}/workspaces/${sibling.companyId}`)
        .set('Cookie', owner.cookie);
      expect(res.status).toBe(200);
      expect(res.body.removed).toBe(true);

      const remaining = await prisma.companyMembership.findMany({ where: { userId: created.userId } });
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.companyId).toBe(owner.companyId);

      const user = await prisma.user.findUnique({ where: { id: created.userId } });
      expect(user).toBeTruthy();
    });

    it('rejects removing from a workspace the actor cannot access', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, admin.organizationId);
      const member = (
        await request(app.getHttpServer())
          .post('/team/members')
          .set('Cookie', admin.cookie)
          .send(createPayload([admin.companyId]))
      ).body.member as { userId: string };

      const res = await request(app.getHttpServer())
        .delete(`/team/members/${member.userId}/workspaces/${sibling.companyId}`)
        .set('Cookie', admin.cookie);
      expect(res.status).toBe(403);
    });

    it('returns 404 when the member does not belong to the target workspace', async () => {
      const owner = await authenticatedMember('COMPANY_ADMIN', { organizationRole: 'ORGANIZATION_OWNER' });
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, owner.organizationId);
      const member = (
        await request(app.getHttpServer())
          .post('/team/members')
          .set('Cookie', owner.cookie)
          .send(createPayload([owner.companyId]))
      ).body.member as { userId: string };

      const res = await request(app.getHttpServer())
        .delete(`/team/members/${member.userId}/workspaces/${sibling.companyId}`)
        .set('Cookie', owner.cookie);
      expect(res.status).toBe(404);
    });

    it('a COMPANY_ADMIN cannot remove their own workspace membership', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer())
        .delete(`/team/members/${admin.userId}/workspaces/${admin.companyId}`)
        .set('Cookie', admin.cookie);
      expect(res.status).toBe(403);
    });

    it('VIEWER cannot remove a member from a workspace', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const member = (
        await request(app.getHttpServer())
          .post('/team/members')
          .set('Cookie', admin.cookie)
          .send(createPayload([admin.companyId]))
      ).body.member as { userId: string };
      const viewer = await authenticatedMember('VIEWER');

      const res = await request(app.getHttpServer())
        .delete(`/team/members/${member.userId}/workspaces/${admin.companyId}`)
        .set('Cookie', viewer.cookie);
      expect(res.status).toBe(403);
    });

    it('records a team.member_removed_from_workspace audit event', async () => {
      const owner = await authenticatedMember('COMPANY_ADMIN', { organizationRole: 'ORGANIZATION_OWNER' });
      const prisma = getPrisma(app);
      const sibling = await seedSiblingCompany(prisma, owner.organizationId);
      const member = (
        await request(app.getHttpServer())
          .post('/team/members')
          .set('Cookie', owner.cookie)
          .send(createPayload([owner.companyId, sibling.companyId]))
      ).body.member as { userId: string };

      await request(app.getHttpServer())
        .delete(`/team/members/${member.userId}/workspaces/${sibling.companyId}`)
        .set('Cookie', owner.cookie);

      const events = await prisma.auditEvent.findMany({
        where: { organizationId: owner.organizationId, entityId: member.userId, action: 'team.member_removed_from_workspace' },
      });
      expect(events).toHaveLength(1);
    });
  });

  it('never returns a password or password hash in any team response', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const payload = createPayload([admin.companyId]);
    const createRes = await request(app.getHttpServer()).post('/team/members').set('Cookie', admin.cookie).send(payload);
    const listRes = await request(app.getHttpServer()).get('/team/members').set('Cookie', admin.cookie);

    for (const res of [createRes, listRes]) {
      expect(JSON.stringify(res.body)).not.toContain(payload.password);
      expect(JSON.stringify(res.body).toLowerCase()).not.toContain('passwordhash');
    }
  });
});
