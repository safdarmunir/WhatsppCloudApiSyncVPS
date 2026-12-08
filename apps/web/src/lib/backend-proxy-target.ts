/**
 * API path namespaces the browser-facing BFF proxy must never forward to.
 * `internal` is apps/api's worker-only surface (campaign ticks, recovery
 * sweeps, webhook processing), called by apps/worker directly over the
 * private network. It is guarded by the worker secret too, but a public
 * hostname must not be a route to it at all. `v1` is the API-key public API:
 * integrations call the API hostname directly, never the web app's session
 * proxy.
 */
const BLOCKED_FIRST_SEGMENTS: ReadonlySet<string> = new Set(['internal', 'v1']);

const MAX_DECODE_PASSES = 5;

function decodeRepeatedly(value: string): string {
  let current = value;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * The first real path segment of `pathname`, judged as conservatively as
 * possible: every percent-escape layer decoded, backslashes treated as
 * separators, empty and `.` segments dropped and `..` resolved.
 */
function firstPathSegment(pathname: string): string | undefined {
  const segments: string[] = [];
  for (const segment of decodeRepeatedly(pathname).replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments[0];
}

/**
 * Builds the upstream URL for a BFF request, or returns null when the
 * request must not be forwarded.
 *
 * The decision is made on the URL that would actually be fetched, not on
 * the route segments Next.js hands us: those are already percent-decoded,
 * and WHATWG URL resolution then interprets `..`, `%2e%2e` and `\` in them.
 * So `['campaigns', '..', 'internal']` resolves to `/internal`, and a
 * segment decoded from `%5C` (or an empty leading segment) turns the path
 * into a protocol-relative reference that replaces the upstream HOST —
 * which would send the caller's session cookie to that host.
 */
export function resolveBackendProxyTarget(
  segments: readonly string[],
  search: string,
  apiInternalUrl: string,
): URL | null {
  const base = new URL(apiInternalUrl);
  let target: URL;
  try {
    target = new URL(`/${segments.join('/')}`, base);
  } catch {
    return null;
  }

  if (target.origin !== base.origin) return null;

  const first = firstPathSegment(target.pathname);
  if (first !== undefined && BLOCKED_FIRST_SEGMENTS.has(first.toLowerCase())) return null;

  target.search = search;
  return target;
}
