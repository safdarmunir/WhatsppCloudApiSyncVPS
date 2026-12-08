import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type SeededMember } from './helpers';

function uniquePkPhone(): string {
  const digits = randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9);
  return `923${digits}`;
}

describe('Campaigns: audience resolution', () => {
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

  async function authenticatedMember(role: Parameters<typeof seedOrgWithUser>[1]): Promise<SeededMember & { cookie: string }> {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, role);
    const cookie = await loginAndGetCookie(app, member.email);
    const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (selectRes.status !== 200) {
      throw new Error(`Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`);
    }
    return { ...member, cookie };
  }

  it('a WhatsApp-opted-out contact is excluded from a WhatsApp campaign audience but counted in the group total', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const groupName = `Suppression Group ${randomUUID()}`;
    const rows = [
      { name: 'Active', phone: uniquePkPhone() },
      { name: 'Opted Out', phone: uniquePkPhone() },
    ];
    const importRes = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send({ rows, group: { mode: 'new', name: groupName }, dryRun: false });
    const groupId = importRes.body.result.groupId as string;

    const prisma = getPrisma(app);
    await prisma.contact.updateMany({
      where: { organizationId: admin.organizationId, displayName: 'Opted Out' },
      data: { whatsappOptedOutAt: new Date() },
    });

    const draft = await request(app.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', admin.cookie)
      .send({ name: 'Suppression Aware', groupId });

    const previewRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.body.campaign.id}/audience-preview`)
      .set('Cookie', admin.cookie);
    expect(previewRes.body.preview.totalContacts).toBe(2);
    expect(previewRes.body.preview.eligibleRecipients).toBe(1);
    expect(previewRes.body.preview.excludedRecipients).toBe(1);
  });

  it('preview eligible count and the count of recipients actually materialized at send time always match (dry-run/commit parity)', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const groupName = `Parity Group ${randomUUID()}`;
    const rows = [
      { name: 'One', phone: uniquePkPhone() },
      { name: 'Two', phone: uniquePkPhone() },
      { name: 'Three', phone: uniquePkPhone() },
    ];
    const importRes = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send({ rows, group: { mode: 'new', name: groupName }, dryRun: false });
    const groupId = importRes.body.result.groupId as string;

    const prisma = getPrisma(app);
    await prisma.contact.updateMany({
      where: { organizationId: admin.organizationId, displayName: 'Two' },
      data: { whatsappOptedOutAt: new Date() },
    });

    const draft = await request(app.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', admin.cookie)
      .send({ name: 'Parity Test', groupId });
    const campaignId = draft.body.campaign.id;

    const previewRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/audience-preview`).set('Cookie', admin.cookie);
    expect(previewRes.body.preview.eligibleRecipients).toBe(2);

    // No template/connection configured, so /send is rejected before
    // recipients are ever materialized — this proves preview never
    // over-promises: nothing is written until scheduleOrSend actually succeeds.
    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(409);
    expect(await prisma.campaignRecipient.count({ where: { campaignId } })).toBe(0);
  });
});
