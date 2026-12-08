import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { MembershipRole } from '@cloudvision/shared';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
} from './helpers';

/**
 * P1 regression suite — team role privilege ceiling.
 *
 * TEAM_MANAGE bottoms out at COMPANY_ADMIN, and PATCH /team/members/:userId
 * previously applied any role from MEMBERSHIP_ROLES with no comparison
 * against the actor's own rank and no self-target check. A COMPANY_ADMIN
 * could therefore promote themselves to PLATFORM_OWNER (the highest rank)
 * or demote the ORGANIZATION_OWNER above them.
 */
describe('Team role privilege ceiling', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  async function actor(role: MembershipRole, options: { organizationRole?: MembershipRole } = {}) {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, role, options);
    const cookie = await loginAndGetCookie(app, member.email);
    const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (selectRes.status !== 200) {
      throw new Error(`Failed to select workspace: ${selectRes.status}`);
    }
    return { ...member, cookie };
  }

  /** Adds a second user to an existing workspace at the given role. */
  async function addMember(
    organizationId: string,
    companyId: string,
    role: MembershipRole,
  ): Promise<{ userId: string }> {
    const prisma = getPrisma(app);
    const suffix = randomUUID();
    const { hashPassword } = await import('@cloudvision/shared');
    const user = await prisma.user.create({
      data: {
        email: `ceiling-${suffix}@example.com`,
        passwordHash: await hashPassword('Sup3r-Secret-Password!'),
        displayName: 'Existing Member',
      },
    });
    const orgMembership = await prisma.organizationMembership.create({
      data: { organizationId, userId: user.id, role, status: 'ACTIVE' },
    });
    await prisma.companyMembership.create({
      data: {
        organizationId,
        companyId,
        organizationMembershipId: orgMembership.id,
        userId: user.id,
        role,
        status: 'ACTIVE',
      },
    });
    return { userId: user.id };
  }

  function patchMember(cookie: string, userId: string, body: Record<string, unknown>) {
    return request(app.getHttpServer())
      .patch(`/team/members/${userId}`)
      .set('Cookie', cookie)
      .send(body);
  }

  it('1. COMPANY_ADMIN cannot assign PLATFORM_OWNER', async () => {
    const admin = await actor('COMPANY_ADMIN');
    const target = await addMember(admin.organizationId, admin.companyId, 'AGENT');

    const res = await patchMember(admin.cookie, target.userId, { role: 'PLATFORM_OWNER' });

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/cannot assign a role higher than your own/i);

    const prisma = getPrisma(app);
    const membership = await prisma.companyMembership.findUnique({
      where: {
        organizationId_companyId_userId: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
          userId: target.userId,
        },
      },
    });
    expect(membership?.role).toBe('AGENT');
  });

  it('1b. COMPANY_ADMIN cannot assign ORGANIZATION_OWNER either', async () => {
    const admin = await actor('COMPANY_ADMIN');
    const target = await addMember(admin.organizationId, admin.companyId, 'AGENT');

    const res = await patchMember(admin.cookie, target.userId, { role: 'ORGANIZATION_OWNER' });

    expect(res.status).toBe(403);
  });

  it('2. COMPANY_ADMIN cannot self-promote', async () => {
    const admin = await actor('COMPANY_ADMIN');

    const res = await patchMember(admin.cookie, admin.userId, { role: 'PLATFORM_OWNER' });

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/cannot change your own role/i);

    const prisma = getPrisma(app);
    const membership = await prisma.companyMembership.findUnique({
      where: {
        organizationId_companyId_userId: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
          userId: admin.userId,
        },
      },
    });
    expect(membership?.role).toBe('COMPANY_ADMIN');
  });

  it('2b. a self role-change is blocked even when it is a demotion (no self-modification at all)', async () => {
    const admin = await actor('COMPANY_ADMIN');

    const res = await patchMember(admin.cookie, admin.userId, { role: 'AGENT' });

    expect(res.status).toBe(403);
  });

  it('2c. COMPANY_ADMIN cannot demote the ORGANIZATION_OWNER above them', async () => {
    const admin = await actor('COMPANY_ADMIN');
    const owner = await addMember(admin.organizationId, admin.companyId, 'ORGANIZATION_OWNER');

    const res = await patchMember(admin.cookie, owner.userId, { role: 'AGENT' });

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/higher than your own/i);
  });

  it('3. a higher-level administrator can still make legitimate role changes', async () => {
    // ORGANIZATION_OWNER (rank 80) promoting an AGENT to COMPANY_ADMIN (60).
    const owner = await actor('ORGANIZATION_OWNER', { organizationRole: 'ORGANIZATION_OWNER' });
    const target = await addMember(owner.organizationId, owner.companyId, 'AGENT');

    const res = await patchMember(owner.cookie, target.userId, { role: 'COMPANY_ADMIN' });

    expect(res.status).toBe(200);
    expect(res.body.member.role).toBe('COMPANY_ADMIN');
  });

  it('3b. equal-rank delegation still works — a COMPANY_ADMIN can appoint another COMPANY_ADMIN', async () => {
    const admin = await actor('COMPANY_ADMIN');
    const target = await addMember(admin.organizationId, admin.companyId, 'AGENT');

    const res = await patchMember(admin.cookie, target.userId, { role: 'COMPANY_ADMIN' });

    expect(res.status).toBe(200);
    expect(res.body.member.role).toBe('COMPANY_ADMIN');
  });

  it('3c. ordinary downward role changes are unaffected', async () => {
    const admin = await actor('COMPANY_ADMIN');
    const target = await addMember(admin.organizationId, admin.companyId, 'AGENT');

    const res = await patchMember(admin.cookie, target.userId, { role: 'MANAGER' });

    expect(res.status).toBe(200);
    expect(res.body.member.role).toBe('MANAGER');
  });

  it('3d. non-role edits on another member are still allowed', async () => {
    const admin = await actor('COMPANY_ADMIN');
    const target = await addMember(admin.organizationId, admin.companyId, 'AGENT');

    const res = await patchMember(admin.cookie, target.userId, { displayName: 'Renamed Person' });

    expect(res.status).toBe(200);
    expect(res.body.member.displayName).toBe('Renamed Person');
  });

  it('4. tenant isolation holds — the ceiling never lets an admin reach another workspace', async () => {
    const adminA = await actor('COMPANY_ADMIN');
    const adminB = await actor('COMPANY_ADMIN');
    const targetInB = await addMember(adminB.organizationId, adminB.companyId, 'AGENT');

    const res = await patchMember(adminA.cookie, targetInB.userId, { role: 'MANAGER' });

    // Not found in the caller's workspace — never a cross-tenant edit.
    expect(res.status).toBe(404);

    const prisma = getPrisma(app);
    const membership = await prisma.companyMembership.findUnique({
      where: {
        organizationId_companyId_userId: {
          organizationId: adminB.organizationId,
          companyId: adminB.companyId,
          userId: targetInB.userId,
        },
      },
    });
    expect(membership?.role).toBe('AGENT');
  });

  it('suspendMember keeps its existing self-suspend protection', async () => {
    const admin = await actor('COMPANY_ADMIN');

    const res = await request(app.getHttpServer())
      .post(`/team/members/${admin.userId}/suspend`)
      .set('Cookie', admin.cookie);

    expect(res.status).toBe(403);
  });
});
