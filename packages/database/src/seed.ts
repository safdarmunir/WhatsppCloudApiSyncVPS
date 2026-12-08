/**
 * Idempotent reviewer bootstrap. Safe to run any number of times: it
 * upserts (never duplicates) one user, one organization, one company, the
 * matching owner memberships, and the workspace selection. Mirrors the
 * reviewer-seed pattern from the cloudvision-whatsapp-saas reference
 * project's README, adapted to this platform's self-contained auth.
 */
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { hashPassword, slugify } from '@cloudvision/shared';
import { getPrismaClient } from './client';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export async function seedReviewer(): Promise<{
  userId: string;
  organizationId: string;
  companyId: string;
}> {
  const email = requireEnv('REVIEWER_EMAIL').trim().toLowerCase();
  const password = requireEnv('REVIEWER_PASSWORD');
  const organizationName = requireEnv('REVIEWER_ORGANIZATION_NAME');
  const companyName = requireEnv('REVIEWER_COMPANY_NAME');

  if (password.length < 8) {
    throw new Error('REVIEWER_PASSWORD must be at least 8 characters.');
  }

  const prisma = getPrismaClient();
  const passwordHash = await hashPassword(password);
  const organizationSlug = slugify(organizationName);
  const companySlug = slugify(companyName);

  const result = await prisma.$transaction(async (tx) => {
    let user = await tx.user.upsert({
      where: { email },
      update: { passwordHash, displayName: 'Meta App Reviewer', reviewerBypass: true },
      create: {
        email,
        passwordHash,
        displayName: 'Meta App Reviewer',
        reviewerBypass: true,
        emailVerifiedAt: new Date(),
      },
    });
    // Idempotent, and never regresses an already-verified timestamp back to
    // null on a re-run — reviewer@example.com must never be redirected into
    // onboarding, in this or any later app-review cycle.
    if (!user.emailVerifiedAt) {
      user = await tx.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
    }

    const organization = await tx.organization.upsert({
      where: { slug: organizationSlug },
      update: { name: organizationName },
      create: { name: organizationName, slug: organizationSlug, createdById: user.id },
    });

    const orgMembership = await tx.organizationMembership.upsert({
      where: { organizationId_userId: { organizationId: organization.id, userId: user.id } },
      update: { role: 'ORGANIZATION_OWNER', status: 'ACTIVE' },
      create: {
        organizationId: organization.id,
        userId: user.id,
        role: 'ORGANIZATION_OWNER',
        status: 'ACTIVE',
        createdById: user.id,
      },
    });

    const company = await tx.company.upsert({
      where: { organizationId_slug: { organizationId: organization.id, slug: companySlug } },
      update: { name: companyName },
      create: {
        organizationId: organization.id,
        name: companyName,
        slug: companySlug,
        createdById: user.id,
      },
    });

    await tx.companyMembership.upsert({
      where: {
        organizationId_companyId_userId: {
          organizationId: organization.id,
          companyId: company.id,
          userId: user.id,
        },
      },
      update: { role: 'ORGANIZATION_OWNER', status: 'ACTIVE' },
      create: {
        organizationId: organization.id,
        companyId: company.id,
        organizationMembershipId: orgMembership.id,
        userId: user.id,
        role: 'ORGANIZATION_OWNER',
        status: 'ACTIVE',
        createdById: user.id,
      },
    });

    await tx.workspacePreference.upsert({
      where: { userId: user.id },
      update: { organizationId: organization.id, companyId: company.id },
      create: { userId: user.id, organizationId: organization.id, companyId: company.id },
    });

    // Belt-and-suspenders alongside the migration's general backfill (every
    // pre-existing company gets COMPLETED) and the user's reviewerBypass
    // flag above — three independent reasons reviewer@example.com is never
    // sent into the onboarding flow.
    await tx.onboardingProgress.upsert({
      where: { organizationId_companyId: { organizationId: organization.id, companyId: company.id } },
      update: { currentStep: 'COMPLETED', completedAt: new Date() },
      create: {
        organizationId: organization.id,
        companyId: company.id,
        currentStep: 'COMPLETED',
        completedAt: new Date(),
      },
    });

    await tx.auditEvent.create({
      data: {
        organizationId: organization.id,
        companyId: company.id,
        actorUserId: user.id,
        action: 'reviewer_seed.upserted',
        entityType: 'user',
        entityId: user.id,
        metadata: { email },
      },
    });

    return { userId: user.id, organizationId: organization.id, companyId: company.id };
  });

  return result;
}

if (require.main === module) {
  seedReviewer()
    .then((result) => {
      // eslint-disable-next-line no-console
      console.log(
        `Reviewer seed complete: user=${result.userId} organization=${result.organizationId} company=${result.companyId}`,
      );
      return getPrismaClient().$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error('Reviewer seed failed:', error);
      await getPrismaClient().$disconnect();
      process.exit(1);
    });
}
