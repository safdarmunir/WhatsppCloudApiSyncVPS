import { execSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma } from './helpers';

describe('Super Admin seed idempotency', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('running the seed twice does not duplicate the user or grant any workspace membership', async () => {
    const suffix = randomUUID();
    const email = `super-admin-seed-${suffix}@example.com`;

    const runSeed = () =>
      execSync('npm run seed:super-admin --workspace @cloudvision/database', {
        cwd: path.resolve(__dirname, '../../..'),
        env: {
          ...process.env,
          SUPER_ADMIN_EMAIL: email,
          SUPER_ADMIN_PASSWORD: 'Super-Admin-Seed-123!',
          SUPER_ADMIN_NAME: 'Seeded Super Admin',
        },
        stdio: 'pipe',
      });

    runSeed();
    runSeed();

    const prisma = getPrisma(app);
    const users = await prisma.user.findMany({ where: { email } });
    expect(users).toHaveLength(1);
    expect(users[0]!.platformRole).toBe('SUPER_ADMIN');

    const orgMemberships = await prisma.organizationMembership.findMany({
      where: { userId: users[0]!.id },
    });
    expect(orgMemberships).toHaveLength(0);

    const companyMemberships = await prisma.companyMembership.findMany({
      where: { userId: users[0]!.id },
    });
    expect(companyMemberships).toHaveLength(0);
  }, 60000);
});
