import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { InternalRouteExposureGuard } from '../src/common/internal-route-exposure.guard';
import { InternalWorkerGuard } from '../src/common/internal-worker.guard';
import { JsonLogger } from '../src/common/logging/json-logger';
import { createRequestLoggingMiddleware } from '../src/common/logging/request-logging.middleware';
import { configureMetaWebhookIngress } from '../src/webhooks/meta-webhook-ingress';
import { createTestApp } from './helpers';

/**
 * apps/api's side of the /internal/* lockdown. The public edge (Caddy, see
 * scripts/verify-caddy-internal-routes.sh) and the web BFF (route.test.ts)
 * refuse the namespace before it reaches this process; these tests cover
 * what the API itself enforces when a request does arrive:
 *
 *   - InternalWorkerGuard is the mandatory authentication check, and
 *   - InternalRouteExposureGuard answers a reverse-proxied request with a
 *     plain 404 even when it carries the correct worker secret.
 *
 * Requests made here go straight to the Nest HTTP server, the same shape as
 * apps/worker's call to http://api:4100 on the private network.
 */

const SECRET = (): string => process.env.INTERNAL_WORKER_SECRET!;

interface InternalRoute {
  name: string;
  path: () => string;
  body?: Record<string, unknown>;
}

const ROUTES: InternalRoute[] = [
  { name: 'campaign recovery sweep', path: () => '/internal/campaigns/sweep' },
  { name: 'webhook recovery sweep', path: () => '/internal/campaigns/webhooks/replay' },
  // An unknown campaign id: processTick finds nothing and returns, so the
  // call exercises the full HTTP path without dispatching anything.
  { name: 'campaign tick', path: () => `/internal/campaigns/${randomUUID()}/tick`, body: {} },
  // An unknown event id: the claim finds no row and records nothing.
  {
    name: 'webhook event processing',
    path: () => `/internal/webhooks/events/${randomUUID()}/process`,
  },
  // An unknown run id: the claim finds no row, so the step is a no-op.
  { name: 'automation step', path: () => `/internal/automations/runs/${randomUUID()}/step` },
  { name: 'automation recovery sweep', path: () => '/internal/automations/sweep' },
  // An unknown message id: the AI run finds nothing to answer and skips, so
  // the call exercises the HTTP path without reaching any provider.
  {
    name: 'ai response',
    path: () => '/internal/ai/respond',
    body: { organizationId: randomUUID(), companyId: randomUUID(), messageId: randomUUID(), attempt: 1 },
  },
];

const PROXY_HEADERS: Array<[string, string]> = [
  ['x-forwarded-for', '203.0.113.7'],
  ['x-forwarded-host', 'api.example.com'],
  ['x-forwarded-proto', 'https'],
  ['x-real-ip', '203.0.113.7'],
  ['forwarded', 'for=203.0.113.7;proto=https'],
];

function post(app: INestApplication, route: InternalRoute, path = route.path()) {
  const req = request(app.getHttpServer()).post(path);
  return route.body ? req.send(route.body) : req;
}

describe('/internal/* routes — API-side protection', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('every internal controller carries both guards, exposure check first', () => {
    it('applies [InternalRouteExposureGuard, InternalWorkerGuard] to every controller under /internal', () => {
      const internalControllers: string[] = [];
      for (const moduleRef of app.get(ModulesContainer).values()) {
        for (const wrapper of moduleRef.controllers.values()) {
          const metatype = wrapper.metatype as (new (...args: never[]) => unknown) | null;
          if (!metatype) continue;
          const paths = ([] as string[]).concat(Reflect.getMetadata(PATH_METADATA, metatype) ?? []);
          if (
            !paths.some(
              (path) => path.replace(/^\/+/, '').toLowerCase().split('/')[0] === 'internal',
            )
          )
            continue;

          internalControllers.push(metatype.name);
          expect(Reflect.getMetadata(GUARDS_METADATA, metatype), metatype.name).toEqual([
            InternalRouteExposureGuard,
            InternalWorkerGuard,
          ]);
        }
      }
      // Guards against this test silently matching nothing.
      expect(internalControllers.sort()).toEqual([
        'AiInternalController',
        'AutomationsInternalController',
        'CampaignsInternalController',
        'OutboundWebhooksInternalController',
        'WebhooksInternalController',
      ]);
    });
  });

  for (const route of ROUTES) {
    describe(route.name, () => {
      it('succeeds for a direct private call with the correct worker secret', async () => {
        const res = await post(app, route).set('authorization', `Bearer ${SECRET()}`);
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
      });

      it('rejects a direct call without an Authorization header', async () => {
        const res = await post(app, route);
        expect(res.status).toBe(401);
      });

      it('rejects malformed Authorization headers', async () => {
        const malformed = [
          SECRET(),
          `Basic ${SECRET()}`,
          `bearer ${SECRET()}`,
          `Bearer  ${SECRET()}`,
          'Bearer',
          'Bearer ',
          `Bearer ${SECRET()}x`,
        ];
        for (const value of malformed) {
          const res = await post(app, route).set('authorization', value);
          expect(res.status, JSON.stringify(value.replace(SECRET(), '<secret>'))).toBe(401);
        }
      });

      it('rejects a wrong secret, including one of the same length and a prefix of the real one', async () => {
        const secret = SECRET();
        const sameLength = secret.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
        for (const wrong of ['not-the-worker-secret-at-all', sameLength, secret.slice(0, -1)]) {
          const res = await post(app, route).set('authorization', `Bearer ${wrong}`);
          expect(res.status).toBe(401);
        }
      });

      it('404s a reverse-proxied request even with the correct worker secret', async () => {
        for (const [header, value] of PROXY_HEADERS) {
          const path = route.path();
          const res = await post(app, route, path)
            .set('authorization', `Bearer ${SECRET()}`)
            .set(header, value);
          expect(res.status, header).toBe(404);
          expect(res.body, header).toEqual({
            message: `Cannot POST ${path}`,
            error: 'Not Found',
            statusCode: 404,
          });
        }
      });

      it('404s a reverse-proxied request without credentials too (not 401 — nothing is revealed)', async () => {
        const res = await post(app, route).set('x-forwarded-for', '203.0.113.7');
        expect(res.status).toBe(404);
      });
    });
  }

  it("a proxied 404 is indistinguishable from Nest's own unknown-route 404", async () => {
    const unknown = await request(app.getHttpServer()).post('/internal/no-such-route');
    const proxied = await request(app.getHttpServer())
      .post('/internal/campaigns/sweep')
      .set('authorization', `Bearer ${SECRET()}`)
      .set('x-forwarded-for', '203.0.113.7');

    expect(unknown.status).toBe(404);
    expect(proxied.status).toBe(404);
    expect(Object.keys(proxied.body).sort()).toEqual(Object.keys(unknown.body).sort());
    expect(proxied.body.error).toBe(unknown.body.error);
  });

  it('Express routes case-insensitively, which is why the edge must match /internal case-insensitively', async () => {
    const direct = await request(app.getHttpServer())
      .post('/INTERNAL/Campaigns/Sweep')
      .set('authorization', `Bearer ${SECRET()}`);
    expect(direct.status).toBe(200);

    // The API-side guard is bound to the handler, so casing cannot route around it.
    const proxied = await request(app.getHttpServer())
      .post('/INTERNAL/Campaigns/Sweep')
      .set('authorization', `Bearer ${SECRET()}`)
      .set('x-forwarded-for', '203.0.113.7');
    expect(proxied.status).toBe(404);
  });

  it('leaves proxied public routes alone', async () => {
    const live = await request(app.getHttpServer())
      .get('/health/live')
      .set('x-forwarded-for', '203.0.113.7')
      .set('x-forwarded-proto', 'https');
    expect(live.status).toBe(200);

    const verify = await request(app.getHttpServer())
      .get('/webhooks/meta/whatsapp')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': process.env.META_WEBHOOK_VERIFY_TOKEN,
        'hub.challenge': '4242',
      })
      .set('x-forwarded-for', '203.0.113.7');
    expect(verify.status).toBe(200);
    expect(verify.text).toBe('4242');
  });
});

describe('/internal/* routes — the worker secret never reaches the logs', () => {
  it('neither the access log nor error logging contains the Authorization value', async () => {
    const logger = new JsonLogger({ service: 'api', level: 'log', json: true });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication({ rawBody: true, logger });
    app.use(cookieParser());
    app.use(createRequestLoggingMiddleware(logger));
    configureMetaWebhookIngress(app);
    await app.init();

    const written: string[] = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(' '));
      }),
    );

    const wrongSecret = `wrong-${'z'.repeat(40)}`;
    try {
      const server = app.getHttpServer();
      await request(server)
        .post('/internal/campaigns/sweep')
        .set('authorization', `Bearer ${SECRET()}`);
      await request(server)
        .post('/internal/campaigns/sweep')
        .set('authorization', `Bearer ${wrongSecret}`);
      await request(server)
        .post('/internal/campaigns/sweep')
        .set('authorization', `Bearer ${SECRET()}`)
        .set('x-forwarded-for', '203.0.113.7');
      // Let `finish` listeners flush their access-log lines.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      for (const spy of consoleSpies) spy.mockRestore();
      await app.close();
    }

    const output = written.join('\n');
    // Proves the capture actually saw the access log for these requests.
    expect(output).toContain('/internal/campaigns/sweep');
    expect(output).not.toContain(SECRET());
    expect(output).not.toContain(wrongSecret);
  });
});
