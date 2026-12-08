import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  seedSiblingCompany,
  selectWorkspace,
} from './helpers';

describe('Tenant isolation and workspace switching', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('lets a member select the workspace they belong to', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'AGENT');
    const cookie = await loginAndGetCookie(app, member.email);

    const res = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    expect(res.status).toBe(200);
    expect(res.body.tenant.companyId).toBe(member.companyId);
    expect(res.body.tenant.role).toBe('AGENT');

    const meRes = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
    expect(meRes.body.tenant.companyId).toBe(member.companyId);
  });

  it('rejects selecting a workspace the user has no membership in (cross-tenant rejection)', async () => {
    const prisma = getPrisma(app);
    const memberA = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const memberB = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');

    const cookieA = await loginAndGetCookie(app, memberA.email);

    // A tries to select B's organization/company.
    const res = await selectWorkspace(app, cookieA, memberB.organizationId, memberB.companyId);
    expect(res.status).toBe(403);

    // A's session must remain unaffected — no tenant selected.
    const meRes = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookieA);
    expect(meRes.body.tenant).toBeNull();
  });

  it('rejects a mismatched organizationId/companyId pair even if each id independently exists', async () => {
    const prisma = getPrisma(app);
    const memberA = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const memberB = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookieA = await loginAndGetCookie(app, memberA.email);

    // Real organizationId (A's own) paired with a company from a different org (B's).
    const res = await selectWorkspace(app, cookieA, memberA.organizationId, memberB.companyId);
    expect(res.status).toBe(403);
  });

  it('an ORGANIZATION_OWNER can select a sibling company with no explicit CompanyMembership row', async () => {
    const prisma = getPrisma(app);
    const owner = await seedOrgWithUser(prisma, 'ORGANIZATION_OWNER');
    const sibling = await seedSiblingCompany(prisma, owner.organizationId);
    const cookie = await loginAndGetCookie(app, owner.email);

    const res = await selectWorkspace(app, cookie, owner.organizationId, sibling.companyId);
    expect(res.status).toBe(200);
    expect(res.body.tenant.role).toBe('ORGANIZATION_OWNER');
    expect(res.body.tenant.companyId).toBe(sibling.companyId);
  });

  it('a plain COMPANY_ADMIN (not org owner) cannot select a sibling company they are not a member of', async () => {
    const prisma = getPrisma(app);
    const admin = await seedOrgWithUser(prisma, 'COMPANY_ADMIN', {
      organizationRole: 'COMPANY_ADMIN',
    });
    const sibling = await seedSiblingCompany(prisma, admin.organizationId);
    const cookie = await loginAndGetCookie(app, admin.email);

    const res = await selectWorkspace(app, cookie, admin.organizationId, sibling.companyId);
    expect(res.status).toBe(403);
  });

  it('switching companies changes which company-scoped data is visible (company switching)', async () => {
    const prisma = getPrisma(app);
    const owner = await seedOrgWithUser(prisma, 'ORGANIZATION_OWNER');
    const sibling = await seedSiblingCompany(prisma, owner.organizationId);
    const cookie = await loginAndGetCookie(app, owner.email);

    await selectWorkspace(app, cookie, owner.organizationId, owner.companyId);
    const firstTeam = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(firstTeam.status).toBe(200);
    expect(firstTeam.body.members.some((m: { userId: string }) => m.userId === owner.userId)).toBe(
      true,
    );

    await selectWorkspace(app, cookie, owner.organizationId, sibling.companyId);
    const secondTeam = await request(app.getHttpServer())
      .get('/team/members')
      .set('Cookie', cookie);
    expect(secondTeam.status).toBe(200);
    // The sibling company has no CompanyMembership rows of its own.
    expect(secondTeam.body.members).toEqual([]);
  });

  it('a revoked membership loses access immediately, without waiting for the session to expire', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'AGENT');
    const cookie = await loginAndGetCookie(app, member.email);

    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    await prisma.companyMembership.updateMany({
      where: {
        organizationId: member.organizationId,
        companyId: member.companyId,
        userId: member.userId,
      },
      data: { status: 'SUSPENDED' },
    });

    const res = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.tenant).toBeNull();
  });

  it('requires an active workspace before touching tenant-scoped routes (TenantRequiredGuard)', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'AGENT');
    const cookie = await loginAndGetCookie(app, member.email);

    const res = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(res.status).toBe(409);
  });

  it('rejects a workspace-select body with malformed ids', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'AGENT');
    const cookie = await loginAndGetCookie(app, member.email);

    const res = await selectWorkspace(app, cookie, 'not-a-uuid', randomUUID());
    expect(res.status).toBe(400);
  });
});
