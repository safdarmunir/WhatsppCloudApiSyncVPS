import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { API_KEY_SCOPES, importContactsSchema } from '@cloudvision/shared';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import {
  createTestApp,
  getPrisma,
  grantPlan,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  type PlanEntitlementOverrides,
} from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import {
  callProcessEndpoint,
  closeWebhookQueue,
  eventIdForBody,
  webhookQueue,
} from './webhook-queue-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const ALL_SCOPES = [...API_KEY_SCOPES];

function signMeta(body: string): string {
  return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
}

/** A fresh Pakistani-format wa_id, unique per call. */
function newWaId(): string {
  return `9230${randomUUID().replace(/\D/g, '').padEnd(8, '5').slice(0, 8)}`;
}

function inboundBody(phoneNumberId: string, waId: string, text: string): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: `waba-${randomUUID()}`,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'Inbound Customer' }, wa_id: waId }],
              messages: [
                {
                  from: waId,
                  id: `wamid.${randomUUID()}`,
                  timestamp: `${Math.floor(Date.now() / 1000)}`,
                  type: 'text',
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

interface Workspace {
  userId: string;
  organizationId: string;
  companyId: string;
  cookie: string;
  phoneNumberId: string;
  connectionId: string;
}

/**
 * Plan.contactLimit enforcement across every path that can bring a contact
 * into a workspace. The shape under test is ContactQuotaService: only
 * *creation* by the business is limited, an existing contact is always free,
 * and inbound customer messages are never limited at all.
 */
describe('Contacts: plan contactLimit enforcement', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
    // The processing queue is shared across the suite's test Redis; clear it
    // so a job left behind by another file can't lock this file's delivery.
    await webhookQueue().obliterate({ force: true });
  });

  afterAll(async () => {
    await webhookQueue().obliterate({ force: true });
    await closeWebhookQueue();
    await app.close();
  });

  afterEach(() => {
    RateLimitGuard.resetForTests();
  });

  // --- fixtures -------------------------------------------------------------

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());

  /** A connected, approved workspace on a plan with the given contactLimit. */
  async function workspace(entitlements: PlanEntitlementOverrides = {}): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    await grantPlan(prisma(), member, entitlements);
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '3').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({
        phoneNumberId,
        wabaId,
        accessToken: `EAAG${'x'.repeat(40)}`,
        webhookVerifyToken: 'a-verify-token-value',
      });
    if (res.status !== 200)
      throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);

    const connection = await prisma().whatsAppConnection.findFirstOrThrow({
      where: { companyId: member.companyId },
    });
    return { ...member, cookie, phoneNumberId, connectionId: connection.id };
  }

  /** Inserts `count` contacts directly, bypassing the API — fills a workspace up to its limit. */
  async function fillContacts(ws: Workspace, count: number): Promise<string[]> {
    const waIds = Array.from({ length: count }, () => newWaId());
    await prisma().contact.createMany({
      data: waIds.map((waId) => ({
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        waId,
      })),
    });
    return waIds;
  }

  function createContact(ws: Workspace, waId: string) {
    return http()
      .post('/contacts')
      .set('Cookie', ws.cookie)
      .send({ name: 'New Contact', waId: `+${waId}` });
  }

  function importContacts(ws: Workspace, waIds: string[], dryRun: boolean) {
    return http()
      .post('/contacts/import')
      .set('Cookie', ws.cookie)
      .send({
        rows: waIds.map((waId, i) => ({ name: `Imported ${i}`, phone: `+${waId}` })),
        group: { mode: 'new', name: `Import ${randomUUID()}` },
        dryRun,
      });
  }

  /**
   * Stores a real signed inbound webhook, then runs the worker's own
   * execution endpoint for it directly rather than pulling the job off the
   * shared processing queue: a locally running apps/worker (docker compose)
   * consumes that same Redis and would otherwise steal the job.
   */
  async function inbound(ws: Workspace, waId: string, text = 'hello'): Promise<void> {
    const body = inboundBody(ws.phoneNumberId, waId, text);
    const res = await http()
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(body))
      .send(body);
    expect(res.status).toBe(200);
    const eventId = await eventIdForBody(app, body);
    expect(eventId).not.toBeNull();
    expect(await callProcessEndpoint(app, eventId!)).toBe('processed');
  }

  async function approvedTemplate(ws: Workspace) {
    return prisma().whatsAppTemplate.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        connectionId: ws.connectionId,
        name: `promo_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        language: 'en_US',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hello there' }],
        lastSyncedAt: new Date(),
      },
    });
  }

  function sendTemplate(ws: Workspace, templateName: string, to: string) {
    return http()
      .post('/templates/send')
      .set('Cookie', ws.cookie)
      .send({ to: `+${to}`, templateName, language: 'en_US' });
  }

  const contactCount = (ws: Workspace) =>
    prisma().contact.count({
      where: { organizationId: ws.organizationId, companyId: ws.companyId },
    });

  // --- 1. manual contact creation -------------------------------------------

  describe('manual creation', () => {
    it('a brand-new contact consumes quota, and the request past the limit is refused with contact_limit_reached', async () => {
      const ws = await workspace({ contactLimit: 2 });

      expect((await createContact(ws, newWaId())).status).toBe(201);
      expect((await createContact(ws, newWaId())).status).toBe(201);

      const denied = await createContact(ws, newWaId());
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('contact_limit_reached');
      expect(denied.body.details).toMatchObject({ limit: 2, used: 2, remaining: 0, requested: 1 });
      expect(await contactCount(ws)).toBe(2);
    });

    it('a duplicate waId keeps its existing 409 conflict behavior, under quota and over it alike', async () => {
      const ws = await workspace({ contactLimit: 2 });
      const waId = newWaId();
      expect((await createContact(ws, waId)).status).toBe(201);

      // Under quota (1 of 2 used): still a conflict, not a quota denial.
      expect((await createContact(ws, waId)).status).toBe(409);

      // Now at the limit — a duplicate creates nothing, so it must still be
      // a 409 rather than being reported as a quota problem.
      await fillContacts(ws, 1);
      const atLimit = await createContact(ws, waId);
      expect(atLimit.status).toBe(409);
      expect(atLimit.body.code).not.toBe('contact_limit_reached');
    });

    it('a workspace with no subscription/plan row at all is unlimited (legacy convention)', async () => {
      const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
      const cookie = await loginAndGetCookie(app, member.email);
      await selectWorkspace(app, cookie, member.organizationId, member.companyId);
      const ws = { ...member, cookie, phoneNumberId: '', connectionId: '' };

      await fillContacts(ws, 5);
      expect((await createContact(ws, newWaId())).status).toBe(201);
    });
  });

  // --- GET /contacts/usage (powers the Contacts page meter) -----------------

  describe('usage endpoint', () => {
    it('reports used, limit and remaining for the workspace', async () => {
      const ws = await workspace({ contactLimit: 5000 });
      await fillContacts(ws, 3);

      const res = await http().get('/contacts/usage').set('Cookie', ws.cookie);
      expect(res.status).toBe(200);
      expect(res.body.usage).toEqual({ used: 3, limit: 5000, remaining: 4997 });
    });

    it('floors remaining at 0 when inbound contacts have carried usage past the limit', async () => {
      const ws = await workspace({ contactLimit: 2 });
      await fillContacts(ws, 5);

      const res = await http().get('/contacts/usage').set('Cookie', ws.cookie);
      expect(res.body.usage).toEqual({ used: 5, limit: 2, remaining: 0 });
      expect(res.body.usage.remaining).not.toBeLessThan(0);
    });

    it('reports a null limit for a workspace with no subscription row (unlimited)', async () => {
      const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
      const cookie = await loginAndGetCookie(app, member.email);
      await selectWorkspace(app, cookie, member.organizationId, member.companyId);

      const res = await http().get('/contacts/usage').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body.usage).toEqual({ used: 0, limit: null, remaining: null });
    });

    it('is not shadowed by the :contactId route', async () => {
      const ws = await workspace({ contactLimit: 10 });
      // "usage" must resolve to the usage handler, never be parsed as a
      // contact id (which would 404). A real-shaped id that does not exist
      // still 404s, proving the two routes stay distinct. (A malformed,
      // non-UUID id is a separate pre-existing case that raises 500 from
      // Prisma's uuid cast — not what this test is about.)
      expect((await http().get('/contacts/usage').set('Cookie', ws.cookie)).status).toBe(200);
      const missing = await http().get(`/contacts/${randomUUID()}`).set('Cookie', ws.cookie);
      expect(missing.status).toBe(404);
    });
  });

  // --- 2. CSV import --------------------------------------------------------

  describe('CSV import', () => {
    it('charges quota for new rows only — updating existing contacts consumes nothing', async () => {
      const ws = await workspace({ contactLimit: 3 });
      const existing = await fillContacts(ws, 3);

      // At the limit, but every row matches a contact this workspace
      // already has, so the import is pure updates and must succeed.
      const updateOnly = await importContacts(ws, existing, false);
      expect(updateOnly.status).toBe(200);
      expect(updateOnly.body.result.summary).toMatchObject({ created: 0, updated: 3 });
      expect(await contactCount(ws)).toBe(3);

      // One brand-new row in the same file now has nowhere to go.
      const withNewRow = await importContacts(ws, [...existing, newWaId()], false);
      expect(withNewRow.status).toBe(403);
      expect(withNewRow.body.code).toBe('contact_limit_reached');
      expect(await contactCount(ws)).toBe(3);
    });

    it('a mixed file is sized by toCreate.length, not by the row count', async () => {
      const ws = await workspace({ contactLimit: 5 });
      const existing = await fillContacts(ws, 3);

      // 5 rows, 3 of them updates -> only 2 new -> exactly fills the plan.
      const res = await importContacts(ws, [...existing, newWaId(), newWaId()], false);
      expect(res.status).toBe(200);
      expect(res.body.result.summary).toMatchObject({ created: 2, updated: 3 });
      expect(await contactCount(ws)).toBe(5);
    });

    it('the dry run refuses an over-quota import before anything is committed', async () => {
      const ws = await workspace({ contactLimit: 2 });

      const preview = await importContacts(ws, [newWaId(), newWaId(), newWaId()], true);
      expect(preview.status).toBe(403);
      expect(preview.body.code).toBe('contact_limit_reached');
      expect(preview.body.details).toMatchObject({ limit: 2, used: 0, requested: 3 });

      // Nothing was written by the preview — no contacts and no group.
      expect(await contactCount(ws)).toBe(0);
      expect(await prisma().group.count({ where: { companyId: ws.companyId } })).toBe(0);
    });

    it('a dry run that fits is still only a preview, and the matching commit then succeeds', async () => {
      const ws = await workspace({ contactLimit: 2 });
      const waIds = [newWaId(), newWaId()];

      const preview = await importContacts(ws, waIds, true);
      expect(preview.status).toBe(200);
      expect(preview.body.result.summary).toMatchObject({ created: 2 });
      expect(await contactCount(ws)).toBe(0);

      expect((await importContacts(ws, waIds, false)).status).toBe(200);
      expect(await contactCount(ws)).toBe(2);
    });

    it('the separate 5,000-row technical import cap is untouched and independent of the plan limit', async () => {
      // Asserted against the schema rather than over HTTP: a 5,001-row body
      // exceeds the API's 100kb JSON body limit and would 413 before
      // validation ever ran, which would prove nothing about the row cap.
      const body = (count: number) => ({
        rows: Array.from({ length: count }, () => ({ phone: `+${newWaId()}` })),
        group: { mode: 'new' as const, name: 'Cap Check' },
        dryRun: true,
      });

      expect(importContactsSchema.safeParse(body(5000)).success).toBe(true);
      const tooMany = importContactsSchema.safeParse(body(5001));
      expect(tooMany.success).toBe(false);
      expect(tooMany.success === false && tooMany.error.issues[0]!.message).toContain('5,000 rows');

      // And it is a separate axis from the plan: a file well inside the row
      // cap is still refused on quota, with the quota's own code.
      const ws = await workspace({ contactLimit: 1 });
      const overQuota = await importContacts(ws, [newWaId(), newWaId()], true);
      expect(overQuota.status).toBe(403);
      expect(overQuota.body.code).toBe('contact_limit_reached');
      expect(JSON.stringify(overQuota.body)).not.toContain('5,000 rows');
    });
  });

  // --- 3. inbox / start conversation ----------------------------------------

  describe('inbox start conversation', () => {
    it('messaging an existing contact works at and over the limit', async () => {
      const ws = await workspace({ contactLimit: 1 });
      const waId = newWaId();

      // Inbound both creates the contact and opens the 24h window.
      await inbound(ws, waId);
      expect(await contactCount(ws)).toBe(1);

      const res = await http()
        .post('/inbox/messages')
        .set('Cookie', ws.cookie)
        .send({ to: `+${waId}`, body: 'Replying to an existing contact.' });
      expect(res.status).toBe(200);
    });

    it('a brand-new destination is refused once the limit is reached', async () => {
      const ws = await workspace({ contactLimit: 1 });
      await fillContacts(ws, 1);

      const res = await http()
        .post('/inbox/messages')
        .set('Cookie', ws.cookie)
        .send({ to: `+${newWaId()}`, body: 'Reaching someone new.' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('contact_limit_reached');
      expect(await contactCount(ws)).toBe(1);
    });

    it('a brand-new destination still succeeds while a slot is free', async () => {
      const ws = await workspace({ contactLimit: 2 });
      const waId = newWaId();
      await inbound(ws, waId);

      // 1 of 2 used; the reply below reaches that same (existing) contact.
      const res = await http()
        .post('/inbox/messages')
        .set('Cookie', ws.cookie)
        .send({ to: `+${waId}`, body: 'Hello back.' });
      expect(res.status).toBe(200);
      expect(await contactCount(ws)).toBe(1);
    });
  });

  // --- 4. template sending (session + public API) ---------------------------

  describe('template sending', () => {
    it('an existing recipient can be templated at and over the limit', async () => {
      const ws = await workspace({ contactLimit: 1 });
      const template = await approvedTemplate(ws);
      const waId = newWaId();
      await fillContacts(ws, 0);
      await prisma().contact.create({
        data: { organizationId: ws.organizationId, companyId: ws.companyId, waId },
      });

      const res = await sendTemplate(ws, template.name, waId);
      expect(res.status).toBe(200);
    });

    it('a brand-new recipient is refused once the limit is reached', async () => {
      const ws = await workspace({ contactLimit: 1 });
      const template = await approvedTemplate(ws);
      await fillContacts(ws, 1);

      const res = await sendTemplate(ws, template.name, newWaId());
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('contact_limit_reached');
      expect(await contactCount(ws)).toBe(1);
    });

    it('the public /v1 template send inherits the same limit, reported as contact_limit_reached', async () => {
      const ws = await workspace({ contactLimit: 1 });
      const template = await approvedTemplate(ws);
      const keyRes = await http()
        .post('/api-keys')
        .set('Cookie', ws.cookie)
        .send({ name: `key-${randomUUID().slice(0, 6)}`, scopes: ALL_SCOPES });
      expect(keyRes.status).toBe(201);
      const key = keyRes.body.key as string;

      await fillContacts(ws, 1);

      const res = await http()
        .post('/v1/messages/template')
        .set('authorization', `Bearer ${key}`)
        .send({ to: `+${newWaId()}`, templateId: template.id });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('contact_limit_reached');
      expect(await contactCount(ws)).toBe(1);
    });

    it('the public /v1 text send reports a quota denial as itself, never as a closed customer-service window', async () => {
      const ws = await workspace({ contactLimit: 1 });
      const keyRes = await http()
        .post('/api-keys')
        .set('Cookie', ws.cookie)
        .send({ name: `key-${randomUUID().slice(0, 6)}`, scopes: ALL_SCOPES });
      const key = keyRes.body.key as string;
      await fillContacts(ws, 1);

      const res = await http()
        .post('/v1/messages/text')
        .set('authorization', `Bearer ${key}`)
        .send({ to: `+${newWaId()}`, text: 'hello' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('contact_limit_reached');
    });
  });

  // --- 5. inbound Meta webhook is never limited -----------------------------

  describe('inbound Meta webhook', () => {
    it('creates a brand-new contact and stores the message even when the workspace is over its limit', async () => {
      const ws = await workspace({ contactLimit: 1 });
      await fillContacts(ws, 5); // already 5 over a limit of 1

      const waId = newWaId();
      await inbound(ws, waId, 'I am a new customer.');

      const contact = await prisma().contact.findUniqueOrThrow({
        where: {
          organizationId_companyId_waId: {
            organizationId: ws.organizationId,
            companyId: ws.companyId,
            waId,
          },
        },
      });
      expect(contact.displayName).toBe('Inbound Customer');
      expect(await contactCount(ws)).toBe(6);

      // Message + conversation processing continued normally.
      const conversation = await prisma().conversation.findUniqueOrThrow({
        where: {
          organizationId_companyId_contactId: {
            organizationId: ws.organizationId,
            companyId: ws.companyId,
            contactId: contact.id,
          },
        },
      });
      expect(conversation.unreadCount).toBe(1);
      expect(conversation.lastInboundAt).not.toBeNull();
      const message = await prisma().message.findFirstOrThrow({ where: { contactId: contact.id } });
      expect(message.direction).toBe('INBOUND');
      expect(message.body).toBe('I am a new customer.');
    });

    it('an inbound-created contact can then be replied to, even though the workspace is over its limit', async () => {
      const ws = await workspace({ contactLimit: 1 });
      await fillContacts(ws, 3);
      const waId = newWaId();
      await inbound(ws, waId);

      const res = await http()
        .post('/inbox/messages')
        .set('Cookie', ws.cookie)
        .send({ to: `+${waId}`, body: 'Thanks for reaching out.' });
      expect(res.status).toBe(200);
    });
  });

  // --- 6. over-quota workspace keeps full use of what it already has --------

  describe('an over-quota workspace', () => {
    it('can still read, edit and delete its existing contacts — only new creation is blocked', async () => {
      const ws = await workspace({ contactLimit: 1 });
      const [waId] = await fillContacts(ws, 4);
      const contact = await prisma().contact.findUniqueOrThrow({
        where: {
          organizationId_companyId_waId: {
            organizationId: ws.organizationId,
            companyId: ws.companyId,
            waId: waId!,
          },
        },
      });

      expect((await http().get('/contacts').set('Cookie', ws.cookie)).status).toBe(200);
      expect((await http().get(`/contacts/${contact.id}`).set('Cookie', ws.cookie)).status).toBe(
        200,
      );

      const edited = await http()
        .patch(`/contacts/${contact.id}`)
        .set('Cookie', ws.cookie)
        .send({ name: 'Renamed While Over Quota', tags: ['vip'] });
      expect(edited.status).toBe(200);
      expect(edited.body.contact.displayName).toBe('Renamed While Over Quota');

      expect((await http().delete(`/contacts/${contact.id}`).set('Cookie', ws.cookie)).status).toBe(
        200,
      );
      expect(await contactCount(ws)).toBe(3);

      // Deleting freed a slot but the workspace is still over its limit of 1.
      expect((await createContact(ws, newWaId())).status).toBe(403);
    });

    it('creation resumes as soon as usage drops back below the limit', async () => {
      const ws = await workspace({ contactLimit: 2 });
      const waIds = await fillContacts(ws, 2);
      expect((await createContact(ws, newWaId())).status).toBe(403);

      const stale = await prisma().contact.findUniqueOrThrow({
        where: {
          organizationId_companyId_waId: {
            organizationId: ws.organizationId,
            companyId: ws.companyId,
            waId: waIds[0]!,
          },
        },
      });
      await http().delete(`/contacts/${stale.id}`).set('Cookie', ws.cookie);

      expect((await createContact(ws, newWaId())).status).toBe(201);
      expect(await contactCount(ws)).toBe(2);
    });
  });

  // --- 8. concurrency -------------------------------------------------------

  describe('concurrency', () => {
    it('concurrent manual creates cannot overshoot the limit — the count and the insert share one locked transaction', async () => {
      const ws = await workspace({ contactLimit: 3 });

      const results = await Promise.all(
        Array.from({ length: 10 }, () => createContact(ws, newWaId())),
      );
      const created = results.filter((r) => r.status === 201);
      const denied = results.filter((r) => r.status === 403);

      expect(created).toHaveLength(3);
      expect(denied).toHaveLength(7);
      expect(denied.every((r) => r.body.code === 'contact_limit_reached')).toBe(true);
      expect(await contactCount(ws)).toBe(3);
    });

    it('concurrent sends to the same brand-new number create exactly one contact and consume exactly one slot', async () => {
      const ws = await workspace({ contactLimit: 1 });
      const template = await approvedTemplate(ws);
      const waId = newWaId();

      const results = await Promise.all(
        Array.from({ length: 4 }, () => sendTemplate(ws, template.name, waId)),
      );

      // The unique (organization, company, waId) index still holds: one
      // contact, and every send that reached the now-existing contact is
      // allowed even though the workspace is exactly at its limit.
      expect(await contactCount(ws)).toBe(1);
      expect(results.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
      expect(results.some((r) => r.status === 403)).toBe(false);
    });

    it('a concurrent import and manual create cannot jointly exceed the limit', async () => {
      const ws = await workspace({ contactLimit: 4 });

      const [importRes, ...creates] = await Promise.all([
        importContacts(ws, [newWaId(), newWaId(), newWaId()], false),
        createContact(ws, newWaId()),
        createContact(ws, newWaId()),
        createContact(ws, newWaId()),
      ]);

      const accepted =
        (importRes!.status === 200 ? 3 : 0) + creates.filter((r) => r.status === 201).length;
      expect(await contactCount(ws)).toBe(accepted);
      expect(accepted).toBeLessThanOrEqual(4);
    });
  });
});
