import { createHmac, randomUUID } from 'node:crypto';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { digestWebhookPayload } from '@cloudvision/shared';
import { AppModule } from '../src/app.module';
import {
  META_WEBHOOK_INVALID_BUDGET,
  META_WEBHOOK_INVALID_WINDOW_MS,
  META_WEBHOOK_MAX_BODY_BYTES,
  MetaWebhookAbuseGate,
} from '../src/webhooks/meta-webhook-ingress';
import { RATE_LIMIT_KEY } from '../src/common/rate-limit.guard';
import { WebhooksController } from '../src/webhooks/webhooks.controller';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobs, getQueuedJob, listen } from './webhook-queue-harness';

const APP_SECRET = 'test-meta-app-secret';
const OLD_IP_LIMIT = 120;

function sign(body: string | Buffer, secret = APP_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function statusBody(phoneNumberId: string, padding = ''): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-ingress',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
              statuses: [
                { id: `wamid.${randomUUID()}`, status: 'delivered', timestamp: `${Math.floor(Date.now() / 1000)}` },
              ],
              ...(padding ? { note: padding } : {}),
            },
          },
        ],
      },
    ],
  });
}

function unknownPhoneNumberId(): string {
  return randomUUID().replace(/\D/g, '').padEnd(15, '3').slice(0, 15);
}

/** Distinct, documentation-range client address per test (RFC 5737 TEST-NET-3). */
let ipCounter = 1;
function freshIp(): string {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

/**
 * Step 3: rate limiting appropriate for a cryptographically signed webhook.
 *
 * Previously `POST /webhooks/meta/whatsapp` sat behind RateLimitGuard at
 * 120/min per source IP, evaluated *before* the signature was checked — so
 * Meta's own signed bursts (campaign status updates from a few Meta egress
 * addresses) could be refused. It also inherited Nest's global JSON parser
 * and its 100 KB default body limit, below Meta's documented 3 MB maximum.
 *
 * These tests drive the real request path: the pre-Nest ingress pipeline
 * mounted by createTestApp, then the Nest controller and service. The app
 * trusts X-Forwarded-For here so individual tests can act as distinct source
 * addresses — the same way production derives req.ip behind Caddy.
 */
describe('Meta webhook ingress: signed traffic is not IP-limited, invalid traffic is', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
    app.getHttpAdapter().getInstance().set('trust proxy', true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await closeWebhookQueue();
    await app.close();
  });

  function post(body: string | Buffer, ip: string, headers: Record<string, string> = {}) {
    return request(app.getHttpServer())
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-forwarded-for', ip)
      .set(headers)
      .send(body);
  }

  function rowsFor(phoneNumberId: string) {
    return getPrisma(app).metaWebhookEvent.count({ where: { metaPhoneNumberId: phoneNumberId } });
  }

  /**
   * Plays the worker for events this suite accepted: runs their queued jobs
   * through the execution endpoint so no RECEIVED row outlives the test. (A
   * leftover backlog in the shared test database would crowd later suites'
   * recovery sweeps.)
   */
  async function processAccepted(eventIds: string[]) {
    const outcomes = await deliverQueuedJobs(app, eventIds);
    expect(Object.values(outcomes).every((outcome) => outcome === 'processed')).toBe(true);
  }

  // ------------------------------------------------------------------ 1
  it('1. a valid signed webhook is accepted, stored durably and queued', async () => {
    const phone = unknownPhoneNumberId();
    const body = statusBody(phone);
    const res = await post(body, freshIp(), { 'x-hub-signature-256': sign(body) });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');

    const event = await getPrisma(app).metaWebhookEvent.findUnique({ where: { eventDigest: digestWebhookPayload(body) } });
    expect(event?.status).toBe('RECEIVED');
    expect(await getQueuedJob(event!.id)).toBeTruthy();
    await processAccepted([event!.id]);
  });

  // ------------------------------------------------------------------ 2
  it(`2. more than ${OLD_IP_LIMIT} valid signed deliveries from ONE source in a minute are all accepted, stored and queued`, async () => {
    const ip = freshIp();
    const phone = unknownPhoneNumberId();
    const total = OLD_IP_LIMIT + 30;
    const bodies = Array.from({ length: total }, () => statusBody(phone));

    const statuses: number[] = [];
    // Bursty, like a campaign's status fan-out: 25 concurrent at a time.
    for (let i = 0; i < bodies.length; i += 25) {
      const batch = await Promise.all(
        bodies.slice(i, i + 25).map((body) => post(body, ip, { 'x-hub-signature-256': sign(body) }).then((r) => r.status)),
      );
      statuses.push(...batch);
    }

    expect(statuses.filter((s) => s === 200)).toHaveLength(total);
    expect(statuses).not.toContain(429);
    expect(await rowsFor(phone)).toBe(total);

    // Each continued into async scheduling.
    const events = await getPrisma(app).metaWebhookEvent.findMany({ where: { metaPhoneNumberId: phone }, select: { id: true } });
    const queued = await Promise.all(events.map((e) => getQueuedJob(e.id)));
    expect(queued.every(Boolean)).toBe(true);
    await processAccepted(events.map((e) => e.id));

    // And the source was never counted as abusive.
    expect(app.get(MetaWebhookAbuseGate).isBlocked(ip).blocked).toBe(false);
  }, 60_000);

  it('2b. the POST route no longer carries the generic IP rate-limit metadata', () => {
    expect(Reflect.getMetadata(RATE_LIMIT_KEY, WebhooksController.prototype.ingest)).toBeUndefined();
  });

  // ------------------------------------------------------------------ 3/4
  it('3/4. invalid or fake signatures are rejected, and a signature header alone grants nothing', async () => {
    const phone = unknownPhoneNumberId();
    const body = statusBody(phone);
    const ip = freshIp();
    const cases: Array<Record<string, string>> = [
      {}, // missing
      { 'x-hub-signature-256': `sha256=${'a'.repeat(64)}` }, // well-formed fake
      { 'x-hub-signature-256': sign(body, 'not-the-app-secret') }, // wrong secret
      { 'x-hub-signature-256': sign(statusBody(phone)) }, // valid for a different body
      { 'x-hub-signature-256': sign(body).replace('sha256=', 'sha1=') }, // wrong scheme
      { 'x-hub-signature-256': 'sha256=' }, // empty
    ];
    for (const headers of cases) {
      const res = await post(body, ip, headers);
      expect(res.status).toBe(401);
    }
    // Nothing reached the database.
    expect(await rowsFor(phone)).toBe(0);
  });

  // ------------------------------------------------------------------ 5
  it('5. a source that keeps failing verification is refused before its body is read, and nothing is stored', async () => {
    const attacker = freshIp();
    const phone = unknownPhoneNumberId();
    const statuses: number[] = [];
    for (let i = 0; i < META_WEBHOOK_INVALID_BUDGET + 15; i += 1) {
      const body = statusBody(phone);
      // A well-formed fake signature header on every request.
      const res = await post(body, attacker, { 'x-hub-signature-256': `sha256=${'b'.repeat(64)}` });
      statuses.push(res.status);
      if (res.status === 429) {
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
        expect(res.headers.connection).toBe('close');
      }
    }
    expect(statuses.slice(0, META_WEBHOOK_INVALID_BUDGET).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(META_WEBHOOK_INVALID_BUDGET).every((s) => s === 429)).toBe(true);
    expect(await rowsFor(phone)).toBe(0);

    // Documented trade-off: while blocked, that address is refused before
    // verification — even a genuinely signed request. Meta never sends
    // invalid signatures, so this only happens to a source that has already
    // sent 30 failures in the window, and ends when the window does.
    const signed = statusBody(phone);
    expect((await post(signed, attacker, { 'x-hub-signature-256': sign(signed) })).status).toBe(429);

    // Other sources are unaffected.
    const other = statusBody(phone);
    expect((await post(other, freshIp(), { 'x-hub-signature-256': sign(other) })).status).toBe(200);
    const stored = await getPrisma(app).metaWebhookEvent.findUnique({ where: { eventDigest: digestWebhookPayload(other) } });
    await processAccepted([stored!.id]);
  });

  it('5b. the invalid-request budget resets when its window ends, and tracked sources stay bounded', () => {
    const gate = new MetaWebhookAbuseGate();
    const t0 = 1_000_000;
    for (let i = 0; i < META_WEBHOOK_INVALID_BUDGET; i += 1) gate.recordRejection('198.51.100.7', t0);
    expect(gate.isBlocked('198.51.100.7', t0 + 1).blocked).toBe(true);
    expect(gate.isBlocked('198.51.100.7', t0 + META_WEBHOOK_INVALID_WINDOW_MS).blocked).toBe(false);

    for (let i = 0; i < 60_000; i += 1) gate.recordRejection(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, t0);
    expect(gate.trackedSources()).toBeLessThanOrEqual(50_000);
  });

  it('5c. repeated invalid requests produce one rejection log line per source window, never the body or signature', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const attacker = freshIp();
    const fakeSignature = `sha256=${'c'.repeat(64)}`;
    const marker = `secret-body-marker-${randomUUID()}`;
    for (let i = 0; i < META_WEBHOOK_INVALID_BUDGET + 10; i += 1) {
      await post(statusBody(unknownPhoneNumberId(), marker), attacker, { 'x-hub-signature-256': fakeSignature });
    }
    const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(attacker));
    expect(lines.filter((line) => line.includes('meta_webhook.rejected'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('meta_webhook.source_blocked'))).toHaveLength(1);
    for (const line of lines) {
      expect(line).not.toContain(marker);
      expect(line).not.toContain(fakeSignature);
      expect(line).not.toContain(APP_SECRET);
    }
  });

  /**
   * Streams `body` to the webhook over a raw socket and resolves with the
   * response status as soon as the server answers — which, for an oversized
   * request, is before the upload finishes. (A normal client that insists on
   * finishing its upload sees the server close the connection instead.)
   */
  async function streamUntilAnswered(
    body: Buffer,
    headers: Record<string, string | number>,
  ): Promise<{ status: number | 'connection-reset'; bytesSent: number }> {
    const base = new URL(await listen(app));
    return new Promise((resolve, reject) => {
      let bytesSent = 0;
      let answered = false;
      const req = http.request(
        { host: base.hostname, port: Number(base.port), method: 'POST', path: '/webhooks/meta/whatsapp', headers },
        (res) => {
          answered = true;
          res.resume();
          resolve({ status: res.statusCode ?? 0, bytesSent });
          req.destroy();
        },
      );
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (answered) return;
        answered = true;
        // The server may close before the client reads its 413 (a TCP reset
        // races the response while the client is still uploading). Either
        // way the request was refused mid-upload.
        if (['ECONNRESET', 'EPIPE', 'ECANCELED', 'ECONNABORTED'].includes(error.code ?? '')) {
          resolve({ status: 'connection-reset', bytesSent });
        }
        else reject(error);
      });
      const chunk = 64 * 1024;
      const pump = (): void => {
        while (!answered && bytesSent < body.length) {
          const next = body.subarray(bytesSent, bytesSent + chunk);
          bytesSent += next.length;
          if (!req.write(next)) {
            req.once('drain', pump);
            return;
          }
        }
        if (!answered) req.end();
      };
      pump();
    });
  }

  // ------------------------------------------------------------------ 6
  it('6. an oversized body declared up front is refused before it is read, even when correctly signed', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const ip = freshIp();
    const phone = unknownPhoneNumberId();
    const body = Buffer.from(statusBody(phone, 'x'.repeat(META_WEBHOOK_MAX_BODY_BYTES)));
    expect(body.length).toBeGreaterThan(META_WEBHOOK_MAX_BODY_BYTES);
    const { status } = await streamUntilAnswered(body, {
      'content-type': 'application/json',
      'content-length': body.length,
      'x-hub-signature-256': sign(body),
      'x-forwarded-for': ip,
    });
    // Refused from the Content-Length header alone: the server answers 413 and
    // closes without draining the upload, so the client sees the 413 or a reset.
    expect([413, 'connection-reset']).toContain(status);
    const rejection = warn.mock.calls.map((call) => String(call[0])).find((line) => line.includes(ip));
    expect(rejection).toContain('"reason":"body_too_large"');
    expect(rejection).toContain('"status":413');
    expect(await rowsFor(phone)).toBe(0);
  });

  it('6a. an oversized chunked body (no Content-Length) is cut off at the cap, even when correctly signed', async () => {
    const phone = unknownPhoneNumberId();
    const body = Buffer.from(statusBody(phone, 'z'.repeat(META_WEBHOOK_MAX_BODY_BYTES + 512 * 1024)));
    const { status } = await streamUntilAnswered(body, {
      'content-type': 'application/json',
      'transfer-encoding': 'chunked',
      'x-hub-signature-256': sign(body),
      'x-forwarded-for': freshIp(),
    });
    expect(status).toBe(413);
    expect(await rowsFor(phone)).toBe(0);
  });

  it('6b. a signed payload above the old 100 KB default but within Meta\'s 3 MB is accepted', async () => {
    const phone = unknownPhoneNumberId();
    const body = statusBody(phone, 'y'.repeat(600 * 1024));
    const res = await post(body, freshIp(), { 'x-hub-signature-256': sign(body) });
    expect(res.status).toBe(200);
    const stored = await getPrisma(app).metaWebhookEvent.findUnique({ where: { eventDigest: digestWebhookPayload(body) } });
    expect(stored).toBeTruthy();
    await processAccepted([stored!.id]);
  });

  it('6c. nothing is parsed or decompressed before authentication', async () => {
    const ip = freshIp();
    // Malformed JSON without a valid signature is an auth failure, not a parse error.
    expect((await post('{"not json', ip, { 'x-hub-signature-256': `sha256=${'d'.repeat(64)}` })).status).toBe(401);

    // Correctly signed but malformed: rejected by the service, nothing stored.
    const malformed = `{"object":"whatsapp_business_account","entry":[${randomUUID()}`;
    expect((await post(malformed, ip, { 'x-hub-signature-256': sign(malformed) })).status).toBe(400);
    expect(
      await getPrisma(app).metaWebhookEvent.count({ where: { eventDigest: digestWebhookPayload(malformed) } }),
    ).toBe(0);

    // A compressed body is refused outright — no decompression for an unauthenticated sender.
    const phone = unknownPhoneNumberId();
    const gz = gzipSync(Buffer.from(statusBody(phone)));
    const res = await post(gz, ip, { 'content-encoding': 'gzip', 'x-hub-signature-256': sign(gz) });
    expect(res.status).toBe(415);
    expect(await rowsFor(phone)).toBe(0);
  });

  it('6d. the controller fails closed if the ingress pipeline was not mounted', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const bare = moduleRef.createNestApplication({ rawBody: true });
    await bare.init();
    try {
      const phone = unknownPhoneNumberId();
      const body = statusBody(phone);
      const res = await request(bare.getHttpServer())
        .post('/webhooks/meta/whatsapp')
        .set('content-type', 'application/json')
        .set('x-hub-signature-256', sign(body))
        .send(body);
      expect(res.status).toBe(500);
      expect(await rowsFor(phone)).toBe(0);
    } finally {
      await bare.close();
    }
  });

  // ------------------------------------------------------------------ 7
  it('7. GET verification is unchanged', async () => {
    const ok = await request(app.getHttpServer())
      .get('/webhooks/meta/whatsapp')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'test-webhook-verify-token', 'hub.challenge': 'challenge-123' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('challenge-123');

    const bad = await request(app.getHttpServer())
      .get('/webhooks/meta/whatsapp')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'challenge-123' });
    expect(bad.status).toBe(403);
  });

  // ------------------------------------------------------------------ 8/9
  it('8/9. login keeps its volumetric IP limit (20/min) — public auth throttling is unchanged', async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1) {
      const res = await request(app.getHttpServer()).post('/auth/login').set('x-forwarded-for', ip).send({});
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 400)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('8b. signup keeps its volumetric IP limit (10 per 10 minutes)', async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const res = await request(app.getHttpServer()).post('/auth/signup').set('x-forwarded-for', ip).send({});
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('8c. a failed-login lockout (Redis-backed AuthThrottleService) still engages', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const statuses: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .set('x-forwarded-for', freshIp())
        .send({ email: member.email, password: `wrong-password-${i}-Aa1!` });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });

  it('8d. tenant-authenticated limits are unchanged (templates sync: 5/min per workspace)', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const phoneNumberId = unknownPhoneNumberId();
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const connected = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: 'EAAG' + 'x'.repeat(40), webhookVerifyToken: 'a-verify-token-value' });
    expect(connected.status).toBe(200);

    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await request(app.getHttpServer()).post('/templates/sync').set('Cookie', cookie)).status);
    }
    expect(statuses.slice(0, 5).every((s) => s === 200)).toBe(true);
    expect(statuses[5]).toBe(429);
  });
});
