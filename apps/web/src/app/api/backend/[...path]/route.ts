import { NextRequest, NextResponse } from 'next/server';
import { resolveBackendProxyTarget } from '@/lib/backend-proxy-target';
import { webEnv } from '@/lib/env';

// Never statically cache this proxy — every response depends on the
// caller's session cookie.
export const dynamic = 'force-dynamic';

async function proxy(req: NextRequest, path: string[]): Promise<NextResponse> {
  // Refused before anything else (including the Origin check) and without
  // contacting the API: the worker-only /internal namespace, and any path
  // that would resolve to a different upstream host. See
  // resolveBackendProxyTarget.
  const targetUrl = resolveBackendProxyTarget(path, req.nextUrl.search, webEnv.apiInternalUrl);
  if (!targetUrl) {
    return new NextResponse(null, { status: 404 });
  }

  const method = req.method;

  // The Origin check the audit's approved architecture calls for: the BFF
  // — not the API — rejects mutating requests with a mismatched Origin.
  // Safe methods (GET/HEAD) are exempt since they must not have side
  // effects.
  if (method !== 'GET' && method !== 'HEAD') {
    const origin = req.headers.get('origin');
    if (!origin || origin !== webEnv.webOrigin) {
      return NextResponse.json({ message: 'Origin not allowed.' }, { status: 403 });
    }
  }

  const forwardHeaders = new Headers();
  const incomingCookie = req.headers.get('cookie');
  if (incomingCookie) forwardHeaders.set('cookie', incomingCookie);
  const contentType = req.headers.get('content-type');
  if (contentType) forwardHeaders.set('content-type', contentType);

  // arrayBuffer (not text()) so binary bodies — e.g. a multipart/form-data
  // image upload — survive the proxy byte-for-byte instead of being
  // decoded/re-encoded as UTF-8 text.
  const upstream = await fetch(targetUrl, {
    method,
    headers: forwardHeaders,
    body: method === 'GET' || method === 'HEAD' ? undefined : await req.arrayBuffer(),
    cache: 'no-store',
  });

  const responseHeaders = new Headers();
  const upstreamContentType = upstream.headers.get('content-type');
  if (upstreamContentType) responseHeaders.set('content-type', upstreamContentType);

  const setCookies =
    typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
  for (const cookie of setCookies) {
    responseHeaders.append('set-cookie', cookie);
  }

  const body = await upstream.arrayBuffer();
  return new NextResponse(body, { status: upstream.status, headers: responseHeaders });
}

interface RouteContext {
  params: Promise<{ path: string[] }>;
}

export async function GET(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxy(req, path);
}

export async function POST(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxy(req, path);
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxy(req, path);
}

export async function PUT(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxy(req, path);
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxy(req, path);
}
