/**
 * Idempotent Super Admin bootstrap. Safe to run any number of times: it
 * upserts (never duplicates) exactly one platform-level user. It
 * deliberately creates NO Organization, Company, or membership rows — a
 * SUPER_ADMIN must never automatically gain workspace message access, so
 * this seed gives them zero workspace footprint by construction.
 */
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { hashPassword } from '@cloudvision/shared';
import { getPrismaClient } from './client';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export async function seedSuperAdmin(): Promise<{ userId: string; email: string }> {
  const email = requireEnv('SUPER_ADMIN_EMAIL').trim().toLowerCase();
  const password = requireEnv('SUPER_ADMIN_PASSWORD');
  const displayName = process.env.SUPER_ADMIN_NAME?.trim() || 'Super Admin';

  if (password.length < 8) {
    throw new Error('SUPER_ADMIN_PASSWORD must be at least 8 characters.');
  }

  const prisma = getPrismaClient();
  const passwordHash = await hashPassword(password);

  const user = await prisma.user.upsert({
    where: { email },
    update: { passwordHash, displayName, platformRole: 'SUPER_ADMIN' },
    create: {
      email,
      passwordHash,
      displayName,
      platformRole: 'SUPER_ADMIN',
      emailVerifiedAt: new Date(),
    },
  });

  return { userId: user.id, email: user.email };
}

if (require.main === module) {
  seedSuperAdmin()
    .then((result) => {
      // eslint-disable-next-line no-console
      console.log(`Super Admin seed complete: user=${result.userId} email=${result.email}`);
      return getPrismaClient().$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error('Super Admin seed failed:', error);
      await getPrismaClient().$disconnect();
      process.exit(1);
    });
}
