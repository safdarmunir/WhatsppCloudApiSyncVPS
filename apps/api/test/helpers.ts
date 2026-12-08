import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Plan, SubscriptionStatus } from '@cloudvision/database';
import request from 'supertest';
import { hashPassword, type MembershipRole } from '@cloudvision/shared';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { META_GRAPH_CLIENT, type MetaGraphClient } from '../src/whatsapp/meta-graph-client';
import { WebhookQueueService } from '../src/webhooks/webhook-queue.service';
import { CampaignQueueService } from '../src/campaigns/campaign-queue.service';
import { configureMetaWebhookIngress } from '../src/webhooks/meta-webhook-ingress';
import { configureContactImportBodyLimit } from '../src/contacts/contact-import-ingress';
import {
  OUTBOUND_WEBHOOK_DESTINATION_POLICY,
  type WebhookDestinationPolicy,
} from '../src/outbound-webhooks/webhook-destination';
import { PUBLIC_API_LIMITS, type PublicApiLimits } from '../src/public-api/api-usage.service';

export interface CreateTestAppOptions {
  /** Overrides the real Meta HTTP client so tests never call graph.facebook.com. */
  metaClient?: MetaGraphClient;
  /**
   * Points the webhook processing producer at a different Redis — tests use
   * an unreachable address to reproduce a Redis outage for real.
   */
  webhookQueueRedisUrl?: string;
  /** Same, for the campaign dispatch/maintenance producer. */
  campaignQueueRedisUrl?: string;
  /** Replaces the outbound webhook SSRF policy (e.g. production rules, a fake DNS resolver). */
  outboundWebhookDestinationPolicy?: WebhookDestinationPolicy;
  /** Replaces the public API short-window limits (tests use small values and their own Redis namespace). */
  publicApiLimits?: PublicApiLimits;
}

export async function createTestApp(options: CreateTestAppOptions = {}): Promise<INestApplication> {
  let moduleBuilder = Test.createTestingModule({ imports: [AppModule] });
  if (options.metaClient) {
    moduleBuilder = moduleBuilder.overrideProvider(META_GRAPH_CLIENT).useValue(options.metaClient);
  }
  if (options.webhookQueueRedisUrl) {
    const redisUrl = options.webhookQueueRedisUrl;
    moduleBuilder = moduleBuilder
      .overrideProvider(WebhookQueueService)
      .useFactory({ factory: () => new WebhookQueueService(redisUrl) });
  }
  if (options.campaignQueueRedisUrl) {
    const redisUrl = options.campaignQueueRedisUrl;
    moduleBuilder = moduleBuilder
      .overrideProvider(CampaignQueueService)
      .useFactory({ factory: () => new CampaignQueueService(redisUrl) });
  }
  if (options.outboundWebhookDestinationPolicy) {
    moduleBuilder = moduleBuilder
      .overrideProvider(OUTBOUND_WEBHOOK_DESTINATION_POLICY)
      .useValue(options.outboundWebhookDestinationPolicy);
  }
  if (options.publicApiLimits) {
    moduleBuilder = moduleBuilder.overrideProvider(PUBLIC_API_LIMITS).useValue(options.publicApiLimits);
  }
  const moduleRef = await moduleBuilder.compile();
  const app = moduleRef.createNestApplication({ rawBody: true });
  // Same pre-Nest pipelines main.ts mounts, in the same order.
  configureContactImportBodyLimit(app);
  app.use(cookieParser());
  configureMetaWebhookIngress(app);
  await app.init();
  return app;
}

export function getPrisma(app: INestApplication): PrismaService {
  return app.get(PrismaService);
}

export const TEST_PASSWORD = 'Sup3r-Secret-Password!';

export interface SeededMember {
  userId: string;
  email: string;
  organizationId: string;
  companyId: string;
  role: MembershipRole;
}

/**
 * Creates one organization + one company + one user who is a member of
 * both with the given role. Every call uses a fresh random suffix so
 * concurrent/sequential tests never collide on unique constraints.
 */
export async function seedOrgWithUser(
  prisma: PrismaService,
  role: MembershipRole,
  options: { organizationRole?: MembershipRole; password?: string } = {},
): Promise<SeededMember> {
  const suffix = randomUUID();
  const email = `test-${suffix}@example.com`;
  const passwordHash = await hashPassword(options.password ?? TEST_PASSWORD);

  const user = await prisma.user.create({
    data: { email, passwordHash, displayName: 'Test User' },
  });
  const organization = await prisma.organization.create({
    data: { name: `Org ${suffix}`, slug: `org-${suffix}` },
  });
  const orgMembership = await prisma.organizationMembership.create({
    data: {
      organizationId: organization.id,
      userId: user.id,
      role: options.organizationRole ?? role,
      status: 'ACTIVE',
    },
  });
  const company = await prisma.company.create({
    data: { organizationId: organization.id, name: `Company ${suffix}`, slug: `company-${suffix}` },
  });
  await prisma.companyMembership.create({
    data: {
      organizationId: organization.id,
      companyId: company.id,
      organizationMembershipId: orgMembership.id,
      userId: user.id,
      role,
      status: 'ACTIVE',
    },
  });

  return { userId: user.id, email, organizationId: organization.id, companyId: company.id, role };
}

/**
 * Seeds a second company inside an *existing* organization, without giving
 * the given user any CompanyMembership row for it — used to prove an
 * ORGANIZATION_OWNER's access cascades from the organization membership
 * alone.
 */
export async function seedSiblingCompany(
  prisma: PrismaService,
  organizationId: string,
): Promise<{ companyId: string }> {
  const suffix = randomUUID();
  const company = await prisma.company.create({
    data: { organizationId, name: `Sibling Company ${suffix}`, slug: `sibling-company-${suffix}` },
  });
  return { companyId: company.id };
}

export async function loginAndGetCookie(
  app: INestApplication,
  email: string,
  password = TEST_PASSWORD,
): Promise<string> {
  const res = await request(app.getHttpServer()).post('/auth/login').send({ email, password });
  if (res.status !== 200) {
    throw new Error(`Login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  const setCookie = res.headers['set-cookie'];
  const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!cookieHeader) throw new Error('No Set-Cookie header returned from login.');
  return cookieHeader.split(';')[0]!;
}

/** A fresh, valid /auth/signup body — every field required by signupSchema, with a unique email. */
export function validSignupPayload(overrides: Partial<Record<string, string>> = {}) {
  const suffix = randomUUID();
  return {
    fullName: 'Test Founder',
    // Signup is four fields now (name, mobile, email, password).
    // businessName/country remain accepted but optional — kept here so the
    // suite still exercises the path where a client sends them.
    mobileNumber: '+15551234567',
    businessName: `Signup Business ${suffix}`,
    country: 'United States',
    email: `signup-${suffix}@example.com`,
    password: TEST_PASSWORD,
    confirmPassword: TEST_PASSWORD,
    ...overrides,
  };
}

/**
 * A pure platform-level SUPER_ADMIN with zero workspace footprint — mirrors
 * packages/database/src/seed-super-admin.ts, which never creates an
 * Organization/Company/membership row for this user.
 */
export async function seedSuperAdminUser(
  prisma: PrismaService,
  password = TEST_PASSWORD,
): Promise<{ userId: string; email: string }> {
  const suffix = randomUUID();
  const email = `super-admin-${suffix}@example.com`;
  const passwordHash = await hashPassword(password);
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash,
      displayName: 'Test Super Admin',
      platformRole: 'SUPER_ADMIN',
      emailVerifiedAt: new Date(),
    },
  });
  return { userId: user.id, email };
}

export function selectWorkspace(
  app: INestApplication,
  cookie: string,
  organizationId: string,
  companyId: string,
) {
  return request(app.getHttpServer())
    .post('/workspaces/select')
    .set('Cookie', cookie)
    .send({ organizationId, companyId });
}

export type PlanEntitlementOverrides = Partial<
  Pick<
    Plan,
    | 'apiAccessEnabled'
    | 'monthlyApiRequestLimit'
    | 'webhooksEnabled'
    | 'webhookSubscriptionLimit'
    | 'contactLimit'
    | 'monthlyOutboundMessageLimit'
    | 'automationLimit'
    | 'aiAgentEnabled'
  >
>;

/**
 * Puts a workspace on a dedicated (inactive, never listed) test plan with the
 * given entitlements — the same WorkspaceSubscription + Plan rows production
 * uses. Everything is enabled with generous limits unless overridden.
 */
export async function grantPlan(
  prisma: PrismaService,
  scope: { organizationId: string; companyId: string },
  entitlements: PlanEntitlementOverrides = {},
  status: SubscriptionStatus = 'ACTIVE',
): Promise<Plan> {
  const plan = await prisma.plan.create({
    data: {
      name: 'Test plan',
      code: `test-${randomUUID()}`,
      monthlyPrice: '0',
      yearlyPrice: '0',
      teamMemberLimit: 100,
      whatsappNumberLimit: 1,
      contactLimit: 100_000,
      monthlyOutboundMessageLimit: 100_000,
      campaignLimit: 100,
      automationLimit: 0,
      aiAgentEnabled: true,
      maxRecipientsPerCampaign: 100_000,
      monthlyWhatsappCampaignSends: 1_000,
      monthlyEmailCampaignSends: 0,
      maxEmailSenders: 0,
      isActive: false,
      apiAccessEnabled: true,
      monthlyApiRequestLimit: 100_000,
      webhooksEnabled: true,
      webhookSubscriptionLimit: 25,
      ...entitlements,
    },
  });
  const { organizationId, companyId } = scope;
  await prisma.workspaceSubscription.upsert({
    where: { organizationId_companyId: { organizationId, companyId } },
    update: { planId: plan.id, status },
    create: { organizationId, companyId, planId: plan.id, status, activatedAt: new Date() },
  });
  return plan;
}
