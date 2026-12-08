import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type SeededMember } from './helpers';

/** Every generated number matches the sample CSV format from the spec ("923480043322") and is real-format-valid per libphonenumber-js. */
function uniquePkPhone(): string {
  const digits = randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9);
  return `923${digits}`;
}

interface ImportRowInput {
  name?: string;
  phone: string;
  email?: string;
  picture?: string;
  company?: string;
  city?: string;
}

describe('Contact import: preview/commit parity, dedup, groups, eligibility inputs', () => {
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

  function importBody(rows: ImportRowInput[], groupName: string, dryRun: boolean) {
    return { rows, group: { mode: 'new' as const, name: groupName }, dryRun };
  }

  it('VIEWER cannot import contacts', async () => {
    const viewer = await authenticatedMember('VIEWER');
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', viewer.cookie)
      .send(importBody([{ name: 'Someone', phone: uniquePkPhone() }], `Group ${randomUUID()}`, true));
    expect(res.status).toBe(403);
  });

  it('dry run and commit report identical summary counts for the same input', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const rows: ImportRowInput[] = [
      { name: 'Zahid', phone: uniquePkPhone(), picture: 'https://ui-avatars.com/api/?name=maruf' },
      { name: 'Sana', phone: uniquePkPhone() },
    ];
    const groupName = `Preview Parity ${randomUUID()}`;

    const preview = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody(rows, groupName, true));
    expect(preview.status).toBe(200);
    expect(preview.body.result.summary).toEqual({ created: 2, updated: 0, skipped: 0, invalid: 0 });
    // A new group is never actually created during a dry run.
    expect(preview.body.result.groupId).toBeNull();

    const prisma = getPrisma(app);
    expect(await prisma.contact.count({ where: { organizationId: admin.organizationId } })).toBe(0);
    expect(await prisma.group.count({ where: { organizationId: admin.organizationId } })).toBe(0);

    const commit = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody(rows, groupName, false));
    expect(commit.status).toBe(200);
    expect(commit.body.result.summary).toEqual({ created: 2, updated: 0, skipped: 0, invalid: 0 });
    expect(commit.body.result.groupId).toBeTruthy();

    const contacts = await prisma.contact.findMany({ where: { organizationId: admin.organizationId } });
    expect(contacts).toHaveLength(2);
    const created = contacts.find((c) => c.displayName === 'Zahid');
    expect(created?.pictureUrl).toBe('https://ui-avatars.com/api/?name=maruf');

    const group = await prisma.group.findUnique({ where: { id: commit.body.result.groupId } });
    expect(group?.name).toBe(groupName);
    const memberships = await prisma.contactGroup.findMany({ where: { groupId: commit.body.result.groupId } });
    expect(memberships).toHaveLength(2);
  });

  it('an in-file duplicate phone number is skipped after the first occurrence', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const phone = uniquePkPhone();
    const rows: ImportRowInput[] = [
      { name: 'First Copy', phone },
      { name: 'Second Copy (dup)', phone },
    ];

    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody(rows, `Dedup ${randomUUID()}`, false));

    expect(res.status).toBe(200);
    expect(res.body.result.summary).toEqual({ created: 1, updated: 0, skipped: 1, invalid: 0 });

    const prisma = getPrisma(app);
    const contact = await prisma.contact.findFirst({ where: { organizationId: admin.organizationId } });
    expect(contact?.displayName).toBe('First Copy');
  });

  it('re-importing an existing phone updates only non-empty safe fields and never blanks existing data', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const phone = uniquePkPhone();

    const first = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(
        importBody(
          [{ name: 'Original Name', phone, email: 'original@example.com', company: 'Acme' }],
          `Update Test ${randomUUID()}`,
          false,
        ),
      );
    expect(first.status).toBe(200);
    expect(first.body.result.summary.created).toBe(1);

    const prisma = getPrisma(app);
    await prisma.contact.updateMany({
      where: { organizationId: admin.organizationId, waId: phone },
      data: { tags: ['vip'], notes: 'Hand-entered note.' },
    });

    // Second import: new name overwrites, email cell left blank must NOT
    // blank the existing email, city is newly supplied.
    const second = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody([{ name: 'Updated Name', phone, city: 'Lahore' }], `Update Test 2 ${randomUUID()}`, false));

    expect(second.status).toBe(200);
    expect(second.body.result.summary).toEqual({ created: 0, updated: 1, skipped: 0, invalid: 0 });

    const row = await prisma.contact.findFirst({ where: { organizationId: admin.organizationId, waId: phone } });
    expect(row?.displayName).toBe('Updated Name');
    expect(row?.email).toBe('original@example.com');
    expect(row?.companyName).toBe('Acme');
    expect(row?.city).toBe('Lahore');
    // Safe-field update never touches tags/notes.
    expect(row?.tags).toEqual(['vip']);
    expect(row?.notes).toBe('Hand-entered note.');
  });

  it('a contact can belong to multiple groups from separate imports', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const phone = uniquePkPhone();

    const first = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody([{ name: 'Multi Group', phone }], `Group A ${randomUUID()}`, false));
    const second = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody([{ name: 'Multi Group', phone }], `Group B ${randomUUID()}`, false));

    expect(first.body.result.summary.created).toBe(1);
    expect(second.body.result.summary.updated).toBe(1);
    expect(first.body.result.groupId).not.toBe(second.body.result.groupId);

    const prisma = getPrisma(app);
    const contact = await prisma.contact.findFirst({ where: { organizationId: admin.organizationId, waId: phone } });
    const memberships = await prisma.contactGroup.findMany({ where: { contactId: contact!.id } });
    expect(memberships.map((m) => m.groupId).sort()).toEqual([first.body.result.groupId, second.body.result.groupId].sort());
  });

  it('an invalid or missing phone number is reported as an invalid row without failing the batch', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const rows: ImportRowInput[] = [
      { name: 'Good Row', phone: uniquePkPhone() },
      { name: 'Bad Phone', phone: 'not-a-phone-number' },
      { name: 'Blank Phone', phone: '' },
    ];

    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody(rows, `Invalid Rows ${randomUUID()}`, true));

    expect(res.status).toBe(200);
    expect(res.body.result.summary).toEqual({ created: 1, updated: 0, skipped: 0, invalid: 2 });
    expect(res.body.result.invalidRows).toHaveLength(2);
    const names = res.body.result.invalidRows.map((r: { name: string | null }) => r.name).sort();
    expect(names).toEqual(['Bad Phone', 'Blank Phone']);
    for (const invalidRow of res.body.result.invalidRows) {
      expect(invalidRow.reason).toContain('phone');
    }
  });

  it('a malformed email is silently omitted, but the row is still imported', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const phone = uniquePkPhone();

    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send(importBody([{ name: 'Bad Email', phone, email: 'not-an-email' }], `Bad Email ${randomUUID()}`, false));

    expect(res.status).toBe(200);
    expect(res.body.result.summary).toEqual({ created: 1, updated: 0, skipped: 0, invalid: 0 });

    const prisma = getPrisma(app);
    const row = await prisma.contact.findFirst({ where: { organizationId: admin.organizationId, waId: phone } });
    expect(row?.email).toBeNull();
  });

  it('the same phone number can be imported into two different workspaces independently', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    const adminB = await authenticatedMember('COMPANY_ADMIN');
    const phone = uniquePkPhone();

    const resA = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', adminA.cookie)
      .send(importBody([{ name: 'Workspace A', phone }], `WS A ${randomUUID()}`, false));
    const resB = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', adminB.cookie)
      .send(importBody([{ name: 'Workspace B', phone }], `WS B ${randomUUID()}`, false));

    expect(resA.body.result.summary.created).toBe(1);
    expect(resB.body.result.summary.created).toBe(1);

    const prisma = getPrisma(app);
    const contactsA = await prisma.contact.findMany({ where: { organizationId: adminA.organizationId, waId: phone } });
    const contactsB = await prisma.contact.findMany({ where: { organizationId: adminB.organizationId, waId: phone } });
    expect(contactsA).toHaveLength(1);
    expect(contactsB).toHaveLength(1);
    expect(contactsA[0]!.displayName).toBe('Workspace A');
    expect(contactsB[0]!.displayName).toBe('Workspace B');
  });
});
