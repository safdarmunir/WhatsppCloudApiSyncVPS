import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * SSRF protection for tenant-controlled outbound webhook URLs.
 *
 * Tenants choose the destination, and the process sending the request sits
 * on the private Docker network next to Postgres, Redis and the worker. So a
 * destination is only ever contacted if it is a public address, and that is
 * checked twice:
 *
 *  1. when a subscription is created or its URL changes (fast feedback), and
 *  2. at every delivery attempt, against a fresh DNS resolution.
 *
 * The attempt then connects to exactly the address it just checked (the
 * resolved IP is pinned into the socket's lookup), so a DNS answer that
 * changes between the check and the connection — DNS rebinding — cannot
 * redirect the request. TLS still verifies the certificate against the
 * original hostname. Redirects are never followed.
 */

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

export interface WebhookDestinationPolicy {
  /**
   * Local development only (OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS):
   * permits http:// and private/loopback destinations. Never true in
   * production — env.ts rejects it.
   */
  allowPrivateNetworks: boolean;
  lookup: HostLookup;
}

export const OUTBOUND_WEBHOOK_DESTINATION_POLICY = Symbol('OUTBOUND_WEBHOOK_DESTINATION_POLICY');

export const systemHostLookup: HostLookup = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
};

/**
 * A destination that must not be contacted. `retryable` distinguishes a
 * transient resolution failure (retry later) from a destination that is not
 * allowed at all (permanent).
 */
export class WebhookDestinationError extends Error {
  public constructor(
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'WebhookDestinationError';
  }
}

const blockedIpv4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // carrier-grade NAT (also Alibaba metadata 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // RFC 1918 (Docker's default bridge ranges live here)
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.31.196.0', 24], // AS112
  ['192.52.193.0', 24], // AMT
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['192.175.48.0', 24], // AS112 direct delegation
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
] as const) {
  blockedIpv4.addSubnet(network, prefix, 'ipv4');
}
// Azure's WireServer/metadata endpoint is a *public* address.
blockedIpv4.addAddress('168.63.129.16', 'ipv4');

/** Only global unicast IPv6 (2000::/3) can be public at all. */
const globalUnicastIpv6 = new BlockList();
globalUnicastIpv6.addSubnet('2000::', 3, 'ipv6');

const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23], // IETF protocol assignments, incl. Teredo 2001::/32
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 — embeds an arbitrary IPv4 address
  ['3fff::', 20], // documentation
] as const) {
  blockedIpv6.addSubnet(network, prefix, 'ipv6');
}

/** True only for an address that is routable on the public internet. */
export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedIpv4.check(address, 'ipv4');
  if (family === 6) {
    // Everything outside 2000::/3 is non-public: ::/8 (unspecified, loopback,
    // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible forms), 64:ff9b::/96
    // NAT64, 100::/64, fc00::/7 unique-local (incl. AWS fd00:ec2::254),
    // fe80::/10 link-local, fec0::/10 site-local and ff00::/8 multicast.
    return globalUnicastIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6');
  }
  return false;
}

const NON_PUBLIC_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp'];

function hostnameOf(url: URL): string {
  // WHATWG URL keeps IPv6 literals bracketed and already normalises
  // decimal/octal/hex IPv4 forms ("http://2130706433") to dotted quads.
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

/**
 * Syntactic checks that need no network. Throws a permanent
 * WebhookDestinationError describing the first problem.
 */
export function parseWebhookUrl(rawUrl: string, policy: Pick<WebhookDestinationPolicy, 'allowPrivateNetworks'>): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WebhookDestinationError('The webhook URL is not a valid absolute URL.', false);
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WebhookDestinationError('The webhook URL must use https.', false);
  }
  if (url.protocol === 'http:' && !policy.allowPrivateNetworks) {
    throw new WebhookDestinationError('The webhook URL must use https.', false);
  }
  if (url.username || url.password) {
    throw new WebhookDestinationError('The webhook URL must not contain credentials.', false);
  }

  const host = hostnameOf(url).toLowerCase();
  if (!host) {
    throw new WebhookDestinationError('The webhook URL has no host.', false);
  }

  if (!policy.allowPrivateNetworks) {
    const literal = isIP(host) !== 0;
    if (literal && !isPublicIpAddress(host)) {
      throw new WebhookDestinationError('The webhook URL points to a private or reserved address.', false);
    }
    if (!literal) {
      const bare = host.replace(/\.$/, '');
      if (
        bare === 'localhost' ||
        NON_PUBLIC_HOST_SUFFIXES.some((suffix) => bare.endsWith(suffix)) ||
        // Single-label names ("api", "postgres", "redis") are container or
        // intranet names, never a public destination.
        !bare.includes('.')
      ) {
        throw new WebhookDestinationError('The webhook URL must use a public hostname.', false);
      }
    }
  }
  return url;
}

export interface CheckedDestination {
  url: URL;
  /** The vetted address the request will connect to. */
  address: string;
  family: 4 | 6;
}

/**
 * Parses the URL and resolves its host, requiring every resolved address to
 * be public (unless private networks are allowed). Rejecting when *any*
 * record is private stops a mixed public/private answer from being used to
 * reach internal infrastructure.
 */
export async function checkWebhookDestination(
  rawUrl: string,
  policy: WebhookDestinationPolicy,
): Promise<CheckedDestination> {
  const url = parseWebhookUrl(rawUrl, policy);
  const host = hostnameOf(url);

  let addresses: ResolvedAddress[];
  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    addresses = [{ address: host, family: literalFamily === 6 ? 6 : 4 }];
  } else {
    try {
      addresses = await policy.lookup(host);
    } catch {
      throw new WebhookDestinationError('The webhook host could not be resolved.', true);
    }
  }
  if (addresses.length === 0) {
    throw new WebhookDestinationError('The webhook host could not be resolved.', true);
  }

  if (!policy.allowPrivateNetworks && addresses.some((entry) => !isPublicIpAddress(entry.address))) {
    throw new WebhookDestinationError('The webhook host resolves to a private or reserved address.', false);
  }

  const chosen = addresses[0]!;
  return { url, address: chosen.address, family: chosen.family };
}

export interface WebhookHttpResponse {
  status: number;
  /** Up to maxPreviewBytes of the response body, decoded as UTF-8. */
  bodyPreview: string;
}

export class WebhookRequestError extends Error {
  public constructor(
    message: string,
    public readonly timedOut: boolean,
  ) {
    super(message);
    this.name = 'WebhookRequestError';
  }
}

export interface SendWebhookRequestInput {
  destination: CheckedDestination;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxPreviewBytes: number;
}

function pinnedLookup(address: string, family: 4 | 6): LookupFunction {
  return ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const wantsAll = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    if (wantsAll) callback(null, [{ address, family }]);
    else callback(null, address, family);
  }) as unknown as LookupFunction;
}

/**
 * One POST to a vetted destination. Never follows redirects (node:http does
 * not), connects only to `destination.address`, and bounds the whole
 * exchange — connect, response headers and the body preview — by timeoutMs.
 * Rejects with WebhookRequestError on network failure or timeout.
 */
export function sendWebhookRequest(input: SendWebhookRequestInput): Promise<WebhookHttpResponse> {
  const { destination, headers, body, timeoutMs, maxPreviewBytes } = input;
  const { url } = destination;
  const host = hostnameOf(url);
  const transport = url.protocol === 'https:' ? https : http;

  return new Promise<WebhookHttpResponse>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const req = transport.request(
      {
        method: 'POST',
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body, 'utf8')) },
        lookup: pinnedLookup(destination.address, destination.family),
        // SNI + certificate verification against the hostname, not the IP.
        ...(url.protocol === 'https:' && isIP(host) === 0 ? { servername: host } : {}),
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const finish = () =>
          settle(() =>
            resolve({
              status: res.statusCode ?? 0,
              bodyPreview: Buffer.concat(chunks).subarray(0, maxPreviewBytes).toString('utf8'),
            }),
          );
        res.on('data', (chunk: Buffer) => {
          if (size < maxPreviewBytes) chunks.push(chunk);
          size += chunk.length;
          if (size >= maxPreviewBytes) {
            finish();
            res.destroy();
          }
        });
        res.on('end', finish);
        res.on('error', finish);
        res.on('close', finish);
      },
    );

    const timer = setTimeout(() => {
      settle(() => reject(new WebhookRequestError(`The request timed out after ${timeoutMs}ms.`, true)));
      req.destroy();
    }, timeoutMs);
    timer.unref();

    req.on('error', (error: NodeJS.ErrnoException) => {
      const code = error.code ? ` (${error.code})` : '';
      settle(() => reject(new WebhookRequestError(`The request could not be completed${code}.`, false)));
    });
    req.end(body);
  });
}
