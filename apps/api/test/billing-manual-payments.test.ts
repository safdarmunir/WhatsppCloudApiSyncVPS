import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { UNCONFIGURED_MANUAL_PAYMENT_NUMBER } from '../src/env';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  seedSuperAdminUser,
  selectWorkspace,
  validSignupPayload,
  TEST_PASSWORD,
  type SeededMember,
} from './helpers';

/** A tiny but real PNG, so the receipt is a genuine image upload. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Manual payment verification, end to end.
 *
 * The invariant every test here circles: a customer can move a payment to
 * PENDING and nothing further. Only a SUPER_ADMIN turns a payment into an
 * ACTIVE subscription.
 */
describe('Billing: manual payment submission and admin verification', () => {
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

  /** A signed-in workspace admin with a workspace selected, no subscription yet. */
  async function customer(
    role: Parameters<typeof seedOrgWithUser>[1] = 'COMPANY_ADMIN',
  ): Promise<SeededMember & { cookie: string }> {
    const member = await seedOrgWithUser(prisma(), role);
    const cookie = await loginAndGetCookie(app, member.email);
    const res = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (res.status !== 200) throw new Error(`select workspace failed: ${res.status}`);
    return { ...member, cookie };
  }

  async function superAdmin(): Promise<string> {
    const admin = await seedSuperAdminUser(prisma());
    return loginAndGetCookie(app, admin.email);
  }

  function submitProof(
    cookie: string,
    overrides: {
      planCode?: string;
      billingCycle?: string;
      method?: string;
      referenceId?: string | null;
      note?: string;
      withReceipt?: boolean;
      receiptBuffer?: Buffer;
      receiptName?: string;
      receiptType?: string;
    } = {},
  ) {
    const req = http().post('/billing/payment-proof').set('Cookie', cookie);
    req.field('planCode', overrides.planCode ?? 'starter');
    req.field('billingCycle', overrides.billingCycle ?? 'MONTHLY');
    req.field('method', overrides.method ?? 'MOBILE_WALLET');
    if (overrides.referenceId !== null) {
      req.field('referenceId', overrides.referenceId ?? `TXN-${randomUUID().slice(0, 10)}`);
    }
    if (overrides.note) req.field('note', overrides.note);
    if (overrides.withReceipt !== false) {
      req.attach('receipt', overrides.receiptBuffer ?? PNG_BYTES, {
        filename: overrides.receiptName ?? 'receipt.png',
        contentType: overrides.receiptType ?? 'image/png',
      });
    }
    return req;
  }

  const overview = (cookie: string) => http().get('/billing/overview').set('Cookie', cookie);

  // --- 1. signup lands in the expected state --------------------------------

  it('1. a fresh signup has no subscription and is in NO_SUBSCRIPTION, not activated', async () => {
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
    const res = await overview(cookie);
    expect(res.status).toBe(200);
    expect(res.body.overview.state).toBe('NO_SUBSCRIPTION');
    expect(res.body.overview.subscriptionStatus).toBeNull();
    expect(res.body.overview.canSubmitProof).toBe(true);
  });

  it('signup requires a mobile number and still rejects a mismatched password', async () => {
    const base = validSignupPayload();
    const noMobile = await http().post('/auth/signup').send({
      fullName: base.fullName,
      email: base.email,
      password: TEST_PASSWORD,
      confirmPassword: TEST_PASSWORD,
    });
    expect(noMobile.status).toBe(400);

    const mismatched = await http().post('/auth/signup').send({
      fullName: base.fullName,
      mobileNumber: '+923001234567',
      email: base.email,
      password: TEST_PASSWORD,
      confirmPassword: 'Something-Else-1!',
    });
    expect(mismatched.status).toBe(400);
  });

  // --- 3. plan values come from the API -------------------------------------

  it('3. the amount recorded comes from the Plan row, not from the request', async () => {
    const ws = await customer();
    const plan = await prisma().plan.findUniqueOrThrow({ where: { code: 'starter' } });

    // A client that tries to declare its own (tiny) amount is ignored.
    const res = await submitProof(ws.cookie, { planCode: 'starter' }).field('amount', '1.00');
    expect(res.status).toBe(201);
    expect(res.body.submission.amount).toBe(plan.monthlyPrice.toString());
    expect(res.body.submission.currency).toBe(plan.currency);
  });

  it('the yearly cycle records the plan’s yearly price', async () => {
    const ws = await customer();
    const plan = await prisma().plan.findUniqueOrThrow({ where: { code: 'professional' } });
    const res = await submitProof(ws.cookie, { planCode: 'professional', billingCycle: 'YEARLY' });
    expect(res.status).toBe(201);
    expect(res.body.submission.amount).toBe(plan.yearlyPrice.toString());
  });

  it('the payee number is served from API configuration, never assumed by the client', async () => {
    const ws = await customer();
    const res = await overview(ws.cookie);
    // Whatever the environment configured — never a number baked into the
    // client, and never a real account committed to this repository.
    expect(res.body.overview.instructions.payeeNumber).toBe(UNCONFIGURED_MANUAL_PAYMENT_NUMBER);
    expect(res.body.overview.instructions.walletLabels).toEqual(
      expect.arrayContaining(['Easypaisa', 'JazzCash', 'NayaPay']),
    );
    expect(res.body.overview.instructions.bankTransferLabel).toBe('Bank / Raast Transfer');
  });

  // --- 4/5/6. submitting proof ----------------------------------------------

  it('4. a customer can submit payment proof and lands in PENDING_VERIFICATION', async () => {
    const ws = await customer();
    const res = await submitProof(ws.cookie, { note: 'Sent from Easypaisa' });
    expect(res.status).toBe(201);
    expect(res.body.submission.status).toBe('PENDING');

    const after = await overview(ws.cookie);
    expect(after.body.overview.state).toBe('PENDING_VERIFICATION');
    expect(after.body.overview.canSubmitProof).toBe(false);
    expect(after.body.overview.latestSubmission.note).toBe('Sent from Easypaisa');
  });

  it('5. a missing transaction / reference ID is rejected', async () => {
    const ws = await customer();
    const res = await submitProof(ws.cookie, { referenceId: null });
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/reference/i);
    expect(await prisma().paymentSubmission.count({ where: { companyId: ws.companyId } })).toBe(0);
  });

  it('6. a missing receipt is rejected', async () => {
    const ws = await customer();
    const res = await submitProof(ws.cookie, { withReceipt: false });
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/receipt/i);
    expect(await prisma().paymentSubmission.count({ where: { companyId: ws.companyId } })).toBe(0);
  });

  it('a receipt of the wrong type is rejected', async () => {
    const ws = await customer();
    const res = await submitProof(ws.cookie, {
      receiptBuffer: Buffer.from('#!/bin/sh\necho hi\n'),
      receiptName: 'payload.sh',
      receiptType: 'application/x-sh',
    });
    expect(res.status).toBe(400);
    expect(await prisma().paymentSubmission.count({ where: { companyId: ws.companyId } })).toBe(0);
  });

  // --- 7/8/9. the security boundary -----------------------------------------

  it('7. a customer cannot approve their own payment', async () => {
    const ws = await customer();
    const submitted = await submitProof(ws.cookie);
    const id = submitted.body.submission.id as string;

    // The admin routes are the only approval path, and they are SUPER_ADMIN only.
    for (const path of [`/admin/payments/${id}/approve`, `/admin/payments/${id}/reject`]) {
      const res = await http().post(path).set('Cookie', ws.cookie).send({ reason: 'let me in' });
      expect(res.status).toBe(403);
    }

    const row = await prisma().paymentSubmission.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('PENDING');
    const sub = await prisma().workspaceSubscription.findUnique({
      where: {
        organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
      },
    });
    expect(sub?.status).toBe('PENDING_APPROVAL');
  });

  it('8. a non-admin cannot reach the admin payment review list or receipts', async () => {
    const ws = await customer();
    const submitted = await submitProof(ws.cookie);
    const id = submitted.body.submission.id as string;

    expect((await http().get('/admin/payments').set('Cookie', ws.cookie)).status).toBe(403);
    expect(
      (await http().get(`/admin/payments/${id}/receipt`).set('Cookie', ws.cookie)).status,
    ).toBe(403);
  });

  it('9. tenant A cannot read tenant B’s payment proof or receipt', async () => {
    const a = await customer();
    const b = await customer();
    const bSubmission = await submitProof(b.cookie);
    const bId = bSubmission.body.submission.id as string;

    // Scoped by (organization, company, id) — B's id simply does not exist for A.
    const receipt = await http().get(`/billing/payments/${bId}/receipt`).set('Cookie', a.cookie);
    expect(receipt.status).toBe(404);

    const history = await http().get('/billing/payments').set('Cookie', a.cookie);
    expect(history.body.submissions).toEqual([]);

    // And A's own overview never leaks B's submission.
    const aOverview = await overview(a.cookie);
    expect(aOverview.body.overview.latestSubmission).toBeNull();
  });

  it('a workspace can read its own receipt bytes back', async () => {
    const ws = await customer();
    const submitted = await submitProof(ws.cookie);
    const id = submitted.body.submission.id as string;

    const res = await http().get(`/billing/payments/${id}/receipt`).set('Cookie', ws.cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(res.body).equals(PNG_BYTES)).toBe(true);
  });

  // --- 10/11. approval -------------------------------------------------------

  it('10 + 11. an admin can approve, which activates the workspace on the plan paid for', async () => {
    const ws = await customer();
    const admin = await superAdmin();
    const submitted = await submitProof(ws.cookie, { planCode: 'professional' });
    const id = submitted.body.submission.id as string;

    const res = await http().post(`/admin/payments/${id}/approve`).set('Cookie', admin).send({});
    expect(res.status).toBe(200);
    expect(res.body.submission.status).toBe('APPROVED');
    expect(res.body.submission.reviewedAt).not.toBeNull();

    const sub = await prisma().workspaceSubscription.findUniqueOrThrow({
      where: {
        organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
      },
      include: { plan: true },
    });
    expect(sub.status).toBe('ACTIVE');
    expect(sub.plan.code).toBe('professional');
    expect(sub.activatedAt).not.toBeNull();

    const after = await overview(ws.cookie);
    expect(after.body.overview.state).toBe('ACTIVE');
    expect(after.body.overview.planName).toBe(sub.plan.name);
  });

  it('17. approving twice is idempotent — no double activation, no error', async () => {
    const ws = await customer();
    const admin = await superAdmin();
    const submitted = await submitProof(ws.cookie);
    const id = submitted.body.submission.id as string;

    const first = await http().post(`/admin/payments/${id}/approve`).set('Cookie', admin).send({});
    const second = await http().post(`/admin/payments/${id}/approve`).set('Cookie', admin).send({});
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.submission.status).toBe('APPROVED');

    const rows = await prisma().paymentSubmission.findMany({ where: { companyId: ws.companyId } });
    expect(rows).toHaveLength(1);
    const sub = await prisma().workspaceSubscription.findUniqueOrThrow({
      where: {
        organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
      },
    });
    expect(sub.status).toBe('ACTIVE');
  });

  // --- 12/13/14. rejection and resubmission ---------------------------------

  it('12 + 13. an admin can reject with a reason, and the customer sees it', async () => {
    const ws = await customer();
    const admin = await superAdmin();
    const submitted = await submitProof(ws.cookie);
    const id = submitted.body.submission.id as string;

    const noReason = await http()
      .post(`/admin/payments/${id}/reject`)
      .set('Cookie', admin)
      .send({});
    expect(noReason.status).toBe(400);

    const rejected = await http()
      .post(`/admin/payments/${id}/reject`)
      .set('Cookie', admin)
      .send({ reason: 'The transaction ID does not match any payment we received.' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.submission.status).toBe('REJECTED');

    const after = await overview(ws.cookie);
    expect(after.body.overview.state).toBe('REJECTED');
    expect(after.body.overview.latestSubmission.rejectionReason).toBe(
      'The transaction ID does not match any payment we received.',
    );
    expect(after.body.overview.canSubmitProof).toBe(true);
  });

  it('14. a rejected customer can submit new proof, and it can then be approved', async () => {
    const ws = await customer();
    const admin = await superAdmin();
    const first = await submitProof(ws.cookie);
    await http()
      .post(`/admin/payments/${first.body.submission.id}/reject`)
      .set('Cookie', admin)
      .send({ reason: 'Receipt was unreadable.' });

    const second = await submitProof(ws.cookie, { referenceId: 'TXN-SECOND-TRY' });
    expect(second.status).toBe(201);
    expect(second.body.submission.status).toBe('PENDING');

    // Both attempts are retained — the history is the audit trail.
    const rows = await prisma().paymentSubmission.findMany({ where: { companyId: ws.companyId } });
    expect(rows).toHaveLength(2);

    const approved = await http()
      .post(`/admin/payments/${second.body.submission.id}/approve`)
      .set('Cookie', admin)
      .send({});
    expect(approved.status).toBe(200);
    const sub = await prisma().workspaceSubscription.findUniqueOrThrow({
      where: {
        organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
      },
    });
    expect(sub.status).toBe('ACTIVE');
  });

  it('a second proof cannot be submitted while one is still pending', async () => {
    const ws = await customer();
    expect((await submitProof(ws.cookie)).status).toBe(201);
    const duplicate = await submitProof(ws.cookie);
    expect(duplicate.status).toBe(409);
    expect(await prisma().paymentSubmission.count({ where: { companyId: ws.companyId } })).toBe(1);
  });

  // --- 15/16/18. gating -----------------------------------------------------

  it('15. a pending proof does not activate the account or unlock product modules', async () => {
    const ws = await customer();
    await submitProof(ws.cookie);

    const sub = await prisma().workspaceSubscription.findUniqueOrThrow({
      where: {
        organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
      },
    });
    expect(sub.status).toBe('PENDING_APPROVAL');
    expect(sub.activatedAt).toBeNull();

    // WorkspaceApprovedGuard still blocks the product API surface.
    expect((await http().get('/contacts').set('Cookie', ws.cookie)).status).toBe(403);
    expect((await http().get('/templates').set('Cookie', ws.cookie)).status).toBe(403);
  });

  it('16. once approved, the product API surface is reachable again', async () => {
    const ws = await customer();
    const admin = await superAdmin();
    const submitted = await submitProof(ws.cookie);
    await http()
      .post(`/admin/payments/${submitted.body.submission.id}/approve`)
      .set('Cookie', admin)
      .send({});

    expect((await http().get('/contacts').set('Cookie', ws.cookie)).status).toBe(200);
    expect((await http().get('/templates').set('Cookie', ws.cookie)).status).toBe(200);
  });

  it('18. an already-active subscription is left alone — no payment proof needed or accepted', async () => {
    const ws = await customer();
    const plan = await prisma().plan.findUniqueOrThrow({ where: { code: 'business' } });
    const activatedAt = new Date('2026-01-01T00:00:00.000Z');
    await prisma().workspaceSubscription.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        planId: plan.id,
        status: 'ACTIVE',
        activatedAt,
      },
    });

    const res = await overview(ws.cookie);
    expect(res.body.overview.state).toBe('ACTIVE');
    expect(res.body.overview.canSubmitProof).toBe(false);

    // And the API refuses a proof rather than disturbing the live subscription.
    expect((await submitProof(ws.cookie)).status).toBe(409);
    const sub = await prisma().workspaceSubscription.findUniqueOrThrow({
      where: {
        organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
      },
      include: { plan: true },
    });
    expect(sub.status).toBe('ACTIVE');
    expect(sub.plan.code).toBe('business');
    expect(sub.activatedAt?.toISOString()).toBe(activatedAt.toISOString());
  });

  it('a VIEWER can read billing state but cannot submit payment', async () => {
    const viewer = await customer('VIEWER');
    expect((await overview(viewer.cookie)).status).toBe(200);
    expect((await submitProof(viewer.cookie)).status).toBe(403);
  });

  // --- admin queue ----------------------------------------------------------

  it('the admin queue lists submissions with the workspace identity a reviewer needs', async () => {
    const ws = await customer();
    const admin = await superAdmin();
    await submitProof(ws.cookie, { referenceId: 'TXN-QUEUE-CHECK' });

    const res = await http().get('/admin/payments?status=PENDING').set('Cookie', admin);
    expect(res.status).toBe(200);
    const row = res.body.submissions.find(
      (s: { referenceId: string }) => s.referenceId === 'TXN-QUEUE-CHECK',
    );
    expect(row).toBeTruthy();
    expect(row.companyId).toBe(ws.companyId);
    expect(row.companyName).toBeTruthy();
    expect(row.submittedByEmail).toBe(ws.email);
    expect(row.status).toBe('PENDING');
    // The list must never carry the receipt bytes themselves.
    expect(row.receiptData).toBeUndefined();
  });
});
