import { execSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma } from './helpers';

describe('Reviewer seed idempotency', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('running the seed twice does not duplicate the user, organization, company, or memberships', async () => {
    const suffix = randomUUID();
    const email = `reviewer-${suffix}@example.com`;
    const orgName = `Reviewer Org ${suffix}`;
    const companyName = `Reviewer Company ${suffix}`;

    const env = {
      ...process.env,
      REVIEWER_EMAIL: email,
      REVIEWER_PASSWORD: 'Reviewer-Password-123!',
      REVIEWER_ORGANIZATION_NAME: orgName,
      REVIEWER_COMPANY_NAME: companyName,
    };

    const runSeed = () =>
      execSync('npm run seed:reviewer --workspace @cloudvision/database', {
        cwd: path.resolve(__dirname, '../../..'),
        env,
        stdio: 'pipe',
      });

    // Run twice — this is the idempotency contract under test.
    runSeed();
    runSeed();

    const prisma = getPrisma(app);

    const users = await prisma.user.findMany({ where: { email } });
    expect(users).toHaveLength(1);

    const organizations = await prisma.organization.findMany({ where: { name: orgName } });
    expect(organizations).toHaveLength(1);
    const organization = organizations[0]!;

    const companies = await prisma.company.findMany({
      where: { organizationId: organization.id, name: companyName },
    });
    expect(companies).toHaveLength(1);
    const company = companies[0]!;

    const orgMemberships = await prisma.organizationMembership.findMany({
      where: { organizationId: organization.id, userId: users[0]!.id },
    });
    expect(orgMemberships).toHaveLength(1);
    expect(orgMemberships[0]!.role).toBe('ORGANIZATION_OWNER');

    const companyMemberships = await prisma.companyMembership.findMany({
      where: { organizationId: organization.id, companyId: company.id, userId: users[0]!.id },
    });
    expect(companyMemberships).toHaveLength(1);

    const workspacePreferences = await prisma.workspacePreference.findMany({
      where: { userId: users[0]!.id },
    });
    expect(workspacePreferences).toHaveLength(1);
    expect(workspacePreferences[0]!.companyId).toBe(company.id);
  }, 60000);

  it('the seeded reviewer can actually log in afterwards', async () => {
    const suffix = randomUUID();
    const email = `reviewer-login-${suffix}@example.com`;
    const password = 'Reviewer-Password-456!';

    execSync('npm run seed:reviewer --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        REVIEWER_EMAIL: email,
        REVIEWER_PASSWORD: password,
        REVIEWER_ORGANIZATION_NAME: `Reviewer Org ${suffix}`,
        REVIEWER_COMPANY_NAME: `Reviewer Company ${suffix}`,
      },
      stdio: 'pipe',
    });

    const request = (await import('supertest')).default;
    const res = await request(app.getHttpServer()).post('/auth/login').send({ email, password });
    expect(res.status).toBe(200);

    const meRes = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Cookie', (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!);
    expect(meRes.status).toBe(200);
    // The reviewer's WorkspacePreference is set by the seed, so a fresh
    // login already has a tenant selected.
    expect(meRes.body.tenant).not.toBeNull();
    expect(meRes.body.tenant.role).toBe('ORGANIZATION_OWNER');
  }, 60000);
});
