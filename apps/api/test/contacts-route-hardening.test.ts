import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { CONTACT_IMPORT_MAX_BODY_BYTES } from '../src/contacts/contact-import-ingress';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  type SeededMember,
} from './helpers';

/**
 * Two pre-existing transport/validation defects on the contacts routes:
 *
 *  1. a malformed contact id reached Prisma and surfaced a 500 from the
 *     uuid cast;
 *  2. the 100 kb default JSON body limit made the schema's 5,000-row import
 *     cap unreachable.
 */
describe('Contacts route hardening', () => {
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

  async function workspace(): Promise<SeededMember & { cookie: string }> {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    const res = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (res.status !== 200) throw new Error(`select workspace failed: ${res.status}`);
    return { ...member, cookie };
  }

  function seedContact(ws: SeededMember, waId = `9230${Date.now()}`.slice(0, 12)) {
    return prisma().contact.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        waId,
        displayName: 'Route Hardening Contact',
      },
    });
  }

  // --- 1. malformed contact ids ---------------------------------------------

  describe('contact id validation', () => {
    it('a valid, existing id returns the contact', async () => {
      const ws = await workspace();
      const contact = await seedContact(ws);

      const res = await http().get(`/contacts/${contact.id}`).set('Cookie', ws.cookie);
      expect(res.status).toBe(200);
      expect(res.body.contact.id).toBe(contact.id);
    });

    it('a valid but non-existent id is a clean 404', async () => {
      const ws = await workspace();
      const res = await http().get(`/contacts/${randomUUID()}`).set('Cookie', ws.cookie);
      expect(res.status).toBe(404);
      expect(String(res.body.message)).toMatch(/not found/i);
    });

    it('a malformed id is a 400 validation error, never a 500, on every contact route', async () => {
      const ws = await workspace();

      const cases: Array<{ method: 'get' | 'patch' | 'delete'; path: string; body?: object }> = [
        { method: 'get', path: '/contacts/not-a-uuid' },
        { method: 'get', path: '/contacts/not-a-uuid/campaign-history' },
        { method: 'patch', path: '/contacts/not-a-uuid', body: { name: 'x' } },
        { method: 'delete', path: '/contacts/not-a-uuid' },
      ];

      for (const { method, path, body } of cases) {
        const req = http()[method](path).set('Cookie', ws.cookie);
        const res = await (body ? req.send(body) : req);
        expect(res.status, `${method.toUpperCase()} ${path}`).toBe(400);
        // Never a database/Prisma detail.
        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toMatch(/prisma/i);
        expect(serialized).not.toMatch(/invalid input syntax|uuid cast|P20\d\d/i);
      }
    });

    it('other malformed id shapes are also rejected, not passed through', async () => {
      const ws = await workspace();
      for (const bad of ['123', 'null', 'undefined', '00000000-0000-0000-0000-00000000000']) {
        const res = await http().get(`/contacts/${bad}`).set('Cookie', ws.cookie);
        expect(res.status, bad).toBe(400);
      }
    });

    it('"usage" still resolves to the usage route, not the id route', async () => {
      const ws = await workspace();
      const res = await http().get('/contacts/usage').set('Cookie', ws.cookie);
      expect(res.status).toBe(200);
      expect(res.body.usage).toBeTruthy();
    });

    it('tenant isolation is unchanged — another workspace’s real id is a 404, not a 400', async () => {
      const a = await workspace();
      const b = await workspace();
      const bContact = await seedContact(b, '923009998888');

      // Well-formed uuid, so it passes validation and is then refused on
      // tenant scoping — the two checks stay distinct.
      const res = await http().get(`/contacts/${bContact.id}`).set('Cookie', a.cookie);
      expect(res.status).toBe(404);
    });
  });

  // --- 2. import body size ---------------------------------------------------

  describe('contact import transport limit', () => {
    function importBody(rowCount: number) {
      return {
        rows: Array.from({ length: rowCount }, (_, i) => ({
          name: `Ayesha Khan ${i}`,
          phone: `+9230${String(10_000_000 + i).slice(0, 8)}`,
          email: `ayesha.khan${i}@example.test`,
          company: 'Zameen Traders Private Limited',
          city: 'Rawalpindi',
        })),
        group: { mode: 'new' as const, name: `Transport ${randomUUID()}` },
        dryRun: true,
      };
    }

    it('a representative 5,000-row import gets past HTTP transport and is validated, not 413d', async () => {
      const ws = await workspace();
      const body = importBody(5000);
      // Sanity: this really is the large payload that used to be rejected.
      expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(500 * 1024);

      const res = await http().post('/contacts/import').set('Cookie', ws.cookie).send(body);

      expect(res.status).not.toBe(413);
      expect(res.status).toBe(200);
      expect(res.body.result.summary.created).toBe(5000);
    }, 60_000);

    it('5,001 rows is still rejected by the schema, not by transport', async () => {
      const ws = await workspace();
      const res = await http()
        .post('/contacts/import')
        .set('Cookie', ws.cookie)
        .send(importBody(5001));

      expect(res.status).toBe(400);
      expect(String(res.body.message)).toContain('5,000 rows');
    }, 60_000);

    it('a grossly oversized payload is still refused at the transport layer', async () => {
      const ws = await workspace();
      // Comfortably past the 2 MB route limit without being enormous.
      const filler = 'x'.repeat(CONTACT_IMPORT_MAX_BODY_BYTES);
      const res = await http()
        .post('/contacts/import')
        .set('Cookie', ws.cookie)
        .set('Content-Type', 'application/json')
        .send(
          `{"rows":[{"phone":"+923001112233","name":"${filler}"}],"group":{"mode":"new","name":"x"},"dryRun":true}`,
        );

      expect(res.status).toBe(413);
    }, 60_000);

    it('every other endpoint keeps the conservative default limit', async () => {
      const ws = await workspace();
      // ~300 kb on a normal JSON route: over the 100 kb default, and this
      // route was never granted the import exemption.
      const res = await http()
        .post('/contacts')
        .set('Cookie', ws.cookie)
        .send({ name: 'x'.repeat(300 * 1024), waId: '+923001112233' });

      expect(res.status).toBe(413);
    });
  });
});
