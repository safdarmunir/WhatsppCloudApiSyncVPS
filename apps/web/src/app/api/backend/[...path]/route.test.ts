import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { NextRequest } from 'next/server';
import { DELETE, GET, PATCH, POST, PUT } from './route';

const WEB_ORIGIN = 'http://localhost:3100';
const API_INTERNAL_URL = 'http://localhost:4100';

function context(path: string[]) {
  return { params: Promise.resolve({ path }) };
}

function mockUpstream(
  body: string,
  init: { status?: number; contentType?: string; setCookies?: string[] } = {},
): Response {
  const headers = new Headers();
  if (init.contentType) headers.set('content-type', init.contentType);
  for (const cookie of init.setCookies ?? []) {
    headers.append('set-cookie', cookie);
  }
  return new Response(body, { status: init.status ?? 200, headers });
}

describe('backend proxy route', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  describe('PATCH', () => {
    it('proxies a PATCH request with a valid Origin through to the API', async () => {
      fetchSpy.mockResolvedValue(mockUpstream(JSON.stringify({ campaign: { id: 'c1', status: 'DRAFT' } }), {
        contentType: 'application/json',
      }));

      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/campaigns/c1`, {
        method: 'PATCH',
        headers: { origin: WEB_ORIGIN, 'content-type': 'application/json', cookie: 'cv_session=abc' },
        body: JSON.stringify({ templateId: 'tpl-1' }),
      });

      const res = await PATCH(req, context(['campaigns', 'c1']));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toBe(`${API_INTERNAL_URL}/campaigns/c1`);
      expect(calledInit).toMatchObject({ method: 'PATCH', cache: 'no-store' });
      // The route forwards req.arrayBuffer() (not the raw string) for every
      // non-GET/HEAD method, byte-for-byte, so binary bodies survive the
      // proxy intact (see route.ts's own comment on this line) — decode it
      // back to confirm fidelity rather than expecting a raw string.
      const forwardedBody = (calledInit as RequestInit).body;
      expect(forwardedBody).toBeInstanceOf(ArrayBuffer);
      expect(new TextDecoder().decode(forwardedBody as ArrayBuffer)).toBe(JSON.stringify({ templateId: 'tpl-1' }));

      const headers = (calledInit as RequestInit).headers as Headers;
      expect(headers.get('cookie')).toBe('cv_session=abc');
      expect(headers.get('content-type')).toBe('application/json');

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(await res.json()).toEqual({ campaign: { id: 'c1', status: 'DRAFT' } });
    });

    it('rejects a PATCH request with no Origin header before ever calling the API', async () => {
      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/campaigns/c1`, {
        method: 'PATCH',
        body: JSON.stringify({ templateId: 'tpl-1' }),
      });

      const res = await PATCH(req, context(['campaigns', 'c1']));

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Origin not allowed.' });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects a PATCH request with a mismatched Origin before ever calling the API', async () => {
      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/campaigns/c1`, {
        method: 'PATCH',
        headers: { origin: 'https://evil.example.com' },
        body: JSON.stringify({ templateId: 'tpl-1' }),
      });

      const res = await PATCH(req, context(['campaigns', 'c1']));

      expect(res.status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('DELETE', () => {
    it('proxies a DELETE request with a valid Origin through to the API', async () => {
      fetchSpy.mockResolvedValue(mockUpstream(JSON.stringify({ deleted: true }), { contentType: 'application/json' }));

      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/campaigns/c1`, {
        method: 'DELETE',
        headers: { origin: WEB_ORIGIN },
      });

      const res = await DELETE(req, context(['campaigns', 'c1']));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toBe(`${API_INTERNAL_URL}/campaigns/c1`);
      expect(calledInit).toMatchObject({ method: 'DELETE', cache: 'no-store' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: true });
    });

    it('rejects a DELETE request with an invalid Origin and never reaches the API', async () => {
      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/campaigns/c1`, {
        method: 'DELETE',
        headers: { origin: 'https://evil.example.com' },
      });

      const res = await DELETE(req, context(['campaigns', 'c1']));

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Origin not allowed.' });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('PUT', () => {
    it('proxies a PUT request with a valid Origin through to the API', async () => {
      fetchSpy.mockResolvedValue(mockUpstream(JSON.stringify({ ok: true }), { contentType: 'application/json' }));

      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/contacts/c1`, {
        method: 'PUT',
        headers: { origin: WEB_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Ada' }),
      });

      const res = await PUT(req, context(['contacts', 'c1']));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ method: 'PUT' });
      expect(res.status).toBe(200);
    });

    it('rejects a PUT request without a valid Origin', async () => {
      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/contacts/c1`, { method: 'PUT' });
      const res = await PUT(req, context(['contacts', 'c1']));
      expect(res.status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('GET (regression — unaffected by the origin check)', () => {
    it('still proxies GET requests without requiring an Origin header', async () => {
      fetchSpy.mockResolvedValue(mockUpstream(JSON.stringify({ campaigns: [] }), { contentType: 'application/json' }));

      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/campaigns?page=2`);
      const res = await GET(req, context(['campaigns']));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toBe(`${API_INTERNAL_URL}/campaigns?page=2`);
      expect((calledInit as RequestInit).body).toBeUndefined();
      expect(res.status).toBe(200);
    });
  });

  describe('POST (regression)', () => {
    it('still requires a valid Origin and proxies through on success', async () => {
      fetchSpy.mockResolvedValue(mockUpstream(JSON.stringify({ ok: true }), { contentType: 'application/json' }));

      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/auth/login`, {
        method: 'POST',
        headers: { origin: WEB_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@example.com', password: 'x' }),
      });

      const res = await POST(req, context(['auth', 'login']));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(200);
    });
  });

  it('forwards a Set-Cookie header (including multiple cookies) from the API back to the browser', async () => {
    fetchSpy.mockResolvedValue(
      mockUpstream(JSON.stringify({ ok: true }), {
        contentType: 'application/json',
        setCookies: ['cv_session=new-token; HttpOnly; Path=/', 'other=value; Path=/'],
      }),
    );

    const req = new NextRequest(`${WEB_ORIGIN}/api/backend/auth/login`, {
      method: 'POST',
      headers: { origin: WEB_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'x' }),
    });

    const res = await POST(req, context(['auth', 'login']));

    const setCookies = res.headers.getSetCookie();
    expect(setCookies).toEqual(['cv_session=new-token; HttpOnly; Path=/', 'other=value; Path=/']);
  });

  it('never caches — always requests the API with cache: "no-store"', async () => {
    fetchSpy.mockResolvedValue(mockUpstream('{}', { contentType: 'application/json' }));

    const req = new NextRequest(`${WEB_ORIGIN}/api/backend/onboarding/status`);
    await GET(req, context(['onboarding', 'status']));

    expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ cache: 'no-store' });
  });

  describe("never forwards to the API's worker-only /internal namespace", () => {
    const WORKER_SECRET = 'w'.repeat(48);
    const HANDLERS = { GET, POST, PUT, PATCH, DELETE } as const;

    // `segments` is what Next.js hands the route: already percent-decoded.
    // `raw` is a representative request path for the same thing.
    const blocked: Array<{ name: string; raw: string; segments: string[] }> = [
      { name: 'bare namespace', raw: 'internal', segments: ['internal'] },
      { name: 'trailing slash', raw: 'internal/', segments: ['internal', ''] },
      {
        name: 'campaign sweep',
        raw: 'internal/campaigns/sweep',
        segments: ['internal', 'campaigns', 'sweep'],
      },
      {
        name: 'webhook replay',
        raw: 'internal/campaigns/webhooks/replay',
        segments: ['internal', 'campaigns', 'webhooks', 'replay'],
      },
      {
        name: 'campaign tick',
        raw: 'internal/campaigns/c1/tick',
        segments: ['internal', 'campaigns', 'c1', 'tick'],
      },
      {
        name: 'webhook process',
        raw: 'internal/webhooks/events/e1/process',
        segments: ['internal', 'webhooks', 'events', 'e1', 'process'],
      },
      {
        name: 'upper case',
        raw: 'INTERNAL/campaigns/sweep',
        segments: ['INTERNAL', 'campaigns', 'sweep'],
      },
      {
        name: 'mixed case',
        raw: 'InTeRnAl/Campaigns/Sweep',
        segments: ['InTeRnAl', 'Campaigns', 'Sweep'],
      },
      {
        name: '%69nternal, decoded by Next',
        raw: '%69nternal/campaigns/sweep',
        segments: ['internal', 'campaigns', 'sweep'],
      },
      {
        name: 'still-encoded segment (double encoding)',
        raw: '%2569nternal/campaigns/sweep',
        segments: ['%69nternal', 'campaigns', 'sweep'],
      },
      {
        name: '%2F inside one segment',
        raw: 'internal%2Fcampaigns%2Fsweep',
        segments: ['internal/campaigns/sweep'],
      },
      {
        name: 'empty leading segments',
        raw: '/internal/campaigns/sweep',
        segments: ['', '', 'internal', 'campaigns', 'sweep'],
      },
      {
        name: 'dot segment',
        raw: './internal/campaigns/sweep',
        segments: ['.', 'internal', 'campaigns', 'sweep'],
      },
      {
        name: 'dot-dot traversal',
        raw: 'campaigns/../internal/campaigns/sweep',
        segments: ['campaigns', '..', 'internal', 'campaigns', 'sweep'],
      },
      {
        name: '%2e%2e traversal',
        raw: 'campaigns/%252e%252e/internal',
        segments: ['campaigns', '%2e%2e', 'internal'],
      },
      {
        name: 'backslash traversal',
        raw: 'campaigns/..%5Cinternal',
        segments: ['campaigns', '..\\internal'],
      },
    ];

    for (const { name, raw, segments } of blocked) {
      it(`404s without contacting the API: ${name}`, async () => {
        for (const [method, handler] of Object.entries(HANDLERS)) {
          const req = new NextRequest(`${WEB_ORIGIN}/api/backend/${raw}?force=1`, {
            method,
            // A correct-looking worker credential and a valid Origin must
            // not change the outcome.
            headers: {
              origin: WEB_ORIGIN,
              authorization: `Bearer ${WORKER_SECRET}`,
              cookie: 'cv_session=abc',
            },
            ...(method === 'GET' ? {} : { body: '{}' }),
          });
          const res = await handler(req, context(segments));
          expect(res.status, `${method} ${raw}`).toBe(404);
          expect(await res.text()).toBe('');
        }
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    }

    it('404s even when the Origin is missing (the path check runs first)', async () => {
      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/internal/campaigns/sweep`, {
        method: 'POST',
      });
      const res = await POST(req, context(['internal', 'campaigns', 'sweep']));
      expect(res.status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('does not block paths that merely start with the same letters', async () => {
      fetchSpy.mockImplementation(async () =>
        mockUpstream('{}', { contentType: 'application/json' }),
      );

      for (const segments of [['internalization'], ['internals', 'x'], ['campaigns', 'internal']]) {
        const req = new NextRequest(`${WEB_ORIGIN}/api/backend/${segments.join('/')}?q=1`);
        const res = await GET(req, context(segments));
        expect(res.status).toBe(200);
      }
      expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([
        `${API_INTERNAL_URL}/internalization?q=1`,
        `${API_INTERNAL_URL}/internals/x?q=1`,
        `${API_INTERNAL_URL}/campaigns/internal?q=1`,
      ]);
    });
  });

  it('never forwards to the API-key public API (/v1), which integrations call on the API hostname', async () => {
    for (const segments of [['v1', 'messages', 'text'], ['V1', 'contacts'], ['campaigns', '..', 'v1', 'contacts']]) {
      const req = new NextRequest(`${WEB_ORIGIN}/api/backend/${segments.join('/')}`, {
        method: 'POST',
        headers: { origin: WEB_ORIGIN, cookie: 'cv_session=abc' },
        body: '{}',
      });
      expect((await POST(req, context(segments))).status).toBe(404);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('never sends the request (and session cookie) to another host', () => {
    const hostChanging: Array<{ name: string; segments: string[] }> = [
      { name: 'empty leading segment', segments: ['', 'evil.example', 'steal'] },
      { name: 'backslash-led segment (from %5C)', segments: ['\\evil.example', 'steal'] },
      { name: 'backslash-led internal host', segments: ['\\internal', 'x'] },
    ];

    for (const { name, segments } of hostChanging) {
      it(`404s without fetching: ${name}`, async () => {
        const req = new NextRequest(`${WEB_ORIGIN}/api/backend/x`, {
          headers: { cookie: 'cv_session=abc' },
        });
        const res = await GET(req, context(segments));
        expect(res.status).toBe(404);
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    }
  });
});
