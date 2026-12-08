import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import {
  createTestApp,
  getPrisma,
  grantPlan,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  validSignupPayload,
  TEST_PASSWORD,
  type SeededMember,
} from './helpers';

/** A tiny but real PNG, so a submitted receipt is a genuine image upload. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * The exact expression the web shell gates the sidebar on — see
 * apps/web/src/app/(app)/layout.tsx, which dashboard/page.tsx mirrors.
 * Mirrored here deliberately: these tests are about which *subscription
 * states* reach the product, and that answer has to be pinned at the layer
 * that decides it rather than at the component that renders the result.
 */
function sidebarIsFull(
  billing: { entitled: boolean } | null,
  opts: { bypassed?: boolean } = {},
): boolean {
  return Boolean(opts.bypassed) || billing === null || billing.entitled;
}

/**
 * Subscription gating: which states reach the full product.
 *
 * One rule, shared by the API's entitlement guards and the web shell
 * (ENTITLED_SUBSCRIPTION_STATUSES): ACTIVE, TRIALING and PAST_DUE are
 * entitled. Everything else is gated — including NO_SUBSCRIPTION, which is
 * precisely the state every brand-new signup lands in.
 */
describe('Subscription gating by state', () => {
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

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());
  const overview = (cookie: string) => http().get('/billing/overview').set('Cookie', cookie);

  /** A signed-in workspace admin with a workspace selected, no subscription yet. */
  async function customer(): Promise<SeededMember & { cookie: string }> {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    const res = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (res.status !== 200) throw new Error(`select workspace failed: ${res.status}`);
    return { ...member, cookie };
  }

  // --- entitled states ------------------------------------------------------

  it.each(['ACTIVE', 'TRIALING', 'PAST_DUE'] as const)(
    '%s is entitled and keeps the full navigation',
    async (status) => {
      const member = await customer();
      await grantPlan(prisma(), member, {}, status);

      const res = await overview(member.cookie);
      expect(res.status).toBe(200);
      expect(res.body.overview.subscriptionStatus).toBe(status);
      expect(res.body.overview.entitled).toBe(true);
      expect(sidebarIsFull(res.body.overview)).toBe(true);
    },
  );

  it('PAST_DUE keeps full access but is still asked to settle up', async () => {
    const member = await customer();
    await grantPlan(prisma(), member, {}, 'PAST_DUE');

    const { overview: o } = (await overview(member.cookie)).body;
    // Entitled, so the product stays open — a payment grace state is not a
    // suspension, and this is what the API guards already assumed.
    expect(o.entitled).toBe(true);
    // ...but it does not pretend the account is settled: the customer-facing
    // state is still a payment state, and a new proof may be submitted.
    expect(o.state).not.toBe('ACTIVE');
    expect(o.canSubmitProof).toBe(true);
  });

  // --- gated states ---------------------------------------------------------

  it.each(['SUSPENDED', 'CANCELLED', 'PENDING_APPROVAL'] as const)(
    '%s is not entitled and gets the reduced shell',
    async (status) => {
      const member = await customer();
      await grantPlan(prisma(), member, {}, status);

      const { overview: o } = (await overview(member.cookie)).body;
      expect(o.subscriptionStatus).toBe(status);
      expect(o.entitled).toBe(false);
      expect(sidebarIsFull(o)).toBe(false);
    },
  );

  it('a workspace with no subscription row at all is NOT entitled', async () => {
    const member = await customer();

    const { overview: o } = (await overview(member.cookie)).body;
    expect(o.subscriptionStatus).toBeNull();
    expect(o.state).toBe('NO_SUBSCRIPTION');
    expect(o.entitled).toBe(false);
    expect(sidebarIsFull(o)).toBe(false);
  });

  // --- the bypass this gate exists to prevent -------------------------------

  it('a brand-new signup cannot bypass the subscription gate', async () => {
    const payload = validSignupPayload();
    const signup = await http().post('/auth/signup').send({
      fullName: payload.fullName,
      mobileNumber: '+923001234567',
      email: payload.email,
      password: TEST_PASSWORD,
      confirmPassword: TEST_PASSWORD,
    });
    expect([200, 201]).toContain(signup.status);

    const cookie = await loginAndGetCookie(app, payload.email as string);

    // Signup creates no WorkspaceSubscription and no PaymentSubmission, so a
    // new account lands in exactly the NO_SUBSCRIPTION state. Were that state
    // ever treated as entitled, every signup would get the product for free.
    const { overview: o } = (await overview(cookie)).body;
    expect(o.subscriptionStatus).toBeNull();
    expect(o.state).toBe('NO_SUBSCRIPTION');
    expect(o.latestSubmission).toBeNull();
    expect(o.entitled).toBe(false);
    expect(sidebarIsFull(o)).toBe(false);
  });

  it('a pending payment verification stays gated', async () => {
    const member = await customer();
    const res = await http()
      .post('/billing/payment-proof')
      .set('Cookie', member.cookie)
      .field('planCode', 'starter')
      .field('billingCycle', 'MONTHLY')
      .field('method', 'MOBILE_WALLET')
      .field('referenceId', `TXN-${randomUUID().slice(0, 10)}`)
      .attach('receipt', PNG_BYTES, { filename: 'receipt.png', contentType: 'image/png' });
    expect([200, 201]).toContain(res.status);

    const { overview: o } = (await overview(member.cookie)).body;
    expect(o.state).toBe('PENDING_VERIFICATION');
    expect(o.entitled).toBe(false);
    expect(sidebarIsFull(o)).toBe(false);
  });

  it('a rejected payment stays gated', async () => {
    const member = await customer();
    const plan = await prisma().plan.findUniqueOrThrow({ where: { code: 'starter' } });
    await prisma().paymentSubmission.create({
      data: {
        organizationId: member.organizationId,
        companyId: member.companyId,
        planId: plan.id,
        amount: plan.monthlyPrice,
        currency: plan.currency,
        billingCycle: 'MONTHLY',
        method: 'MOBILE_WALLET',
        referenceId: `TXN-${randomUUID().slice(0, 10)}`,
        status: 'REJECTED',
        receiptData: PNG_BYTES,
        receiptMimeType: 'image/png',
        receiptFilename: 'receipt.png',
        receiptBytes: PNG_BYTES.byteLength,
        submittedByUserId: member.userId,
        rejectionReason: 'Reference not found.',
      },
    });

    const { overview: o } = (await overview(member.cookie)).body;
    expect(o.state).toBe('REJECTED');
    expect(o.entitled).toBe(false);
    expect(sidebarIsFull(o)).toBe(false);
  });

  // --- the two non-subscription escape hatches, both deliberate -------------

  it('the reviewer bypass keeps full navigation without any subscription', async () => {
    const member = await customer();
    const { overview: o } = (await overview(member.cookie)).body;

    expect(o.entitled).toBe(false);
    expect(sidebarIsFull(o, { bypassed: true })).toBe(true);
  });

  it('a failed billing read fails open rather than locking a paying customer out', () => {
    // getBillingOverview() returns null only when the API read itself fails.
    // That is an availability decision, not an entitlement one — it must not
    // be mistaken for (or reused as) a legacy-workspace bypass.
    expect(sidebarIsFull(null)).toBe(true);
  });
});
