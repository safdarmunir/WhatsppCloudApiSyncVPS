import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkWebhookDestination,
  isPublicIpAddress,
  parseWebhookUrl,
  sendWebhookRequest,
  WebhookDestinationError,
  WebhookRequestError,
  type ResolvedAddress,
  type WebhookDestinationPolicy,
} from '../src/outbound-webhooks/webhook-destination';

function productionPolicy(records: Record<string, ResolvedAddress[]> = {}): WebhookDestinationPolicy {
  return {
    allowPrivateNetworks: false,
    lookup: async (hostname) => {
      const found = records[hostname];
      if (!found) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
      return found;
    },
  };
}

async function rejection(promise: Promise<unknown>): Promise<WebhookDestinationError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WebhookDestinationError) return error;
    throw error;
  }
  throw new Error('expected a WebhookDestinationError');
}

describe('outbound webhook destination policy (SSRF)', () => {
  it('classifies public and non-public addresses', () => {
    for (const address of ['8.8.8.8', '93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e']) {
      expect(isPublicIpAddress(address), address).toBe(true);
    }
    for (const address of [
      '127.0.0.1',
      '127.255.255.254',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.100.100.200',
      '168.63.129.16',
      '192.0.2.10',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '64:ff9b::a00:1',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '2002:7f00:1::',
      '2001::1',
      'not-an-ip',
    ]) {
      expect(isPublicIpAddress(address), address).toBe(false);
    }
  });

  it('rejects unsafe URLs without any network access in production mode', () => {
    const policy = { allowPrivateNetworks: false };
    const unsafe = [
      'http://hooks.example.com/x', // not https
      'ftp://hooks.example.com/x',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@hooks.example.com/x',
      'https://token@hooks.example.com/x',
      'https://localhost/x',
      'https://LOCALHOST./x',
      'https://n8n.localhost/x',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://printer.local/x',
      'https://api/internal/campaigns/sweep', // single-label container name
      'https://postgres:5432/',
      'https://127.0.0.1/x',
      'https://2130706433/x', // 127.0.0.1 in decimal
      'https://0x7f.1/x',
      'https://10.0.0.5/x',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/x',
      'https://[::ffff:127.0.0.1]/x',
      'https://[fd00:ec2::254]/x',
      'not a url',
    ];
    for (const url of unsafe) {
      expect(() => parseWebhookUrl(url, policy), url).toThrow(WebhookDestinationError);
    }
    expect(parseWebhookUrl('https://n8n.example.com/webhook/cloudvision', policy).hostname).toBe('n8n.example.com');
    expect(parseWebhookUrl('https://93.184.216.34:8443/hook', policy).port).toBe('8443');
  });

  it('allows http and private destinations only when explicitly permitted (local development)', () => {
    const dev = { allowPrivateNetworks: true };
    expect(parseWebhookUrl('http://localhost:5678/webhook/cloudvision', dev).port).toBe('5678');
    expect(parseWebhookUrl('http://host.docker.internal:5678/webhook/cloudvision', dev).hostname).toBe('host.docker.internal');
    // Credentials and non-http schemes stay forbidden even then.
    expect(() => parseWebhookUrl('http://u:p@localhost:5678/x', dev)).toThrow(WebhookDestinationError);
    expect(() => parseWebhookUrl('gopher://localhost/x', dev)).toThrow(WebhookDestinationError);
  });

  it('rejects a public-looking hostname that resolves to a private address, including mixed answers', async () => {
    const policy = productionPolicy({
      'rebind.example.com': [{ address: '127.0.0.1', family: 4 }],
      'mixed.example.com': [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.8', family: 4 },
      ],
      'v6private.example.com': [{ address: 'fd12::1', family: 6 }],
      'ok.example.com': [{ address: '93.184.216.34', family: 4 }],
    });

    for (const url of ['https://rebind.example.com/x', 'https://mixed.example.com/x', 'https://v6private.example.com/x']) {
      const error = await rejection(checkWebhookDestination(url, policy));
      expect(error.retryable, url).toBe(false);
      expect(error.message).toMatch(/private or reserved/);
    }

    const unresolvable = await rejection(checkWebhookDestination('https://missing.example.com/x', policy));
    expect(unresolvable.retryable).toBe(true);

    const ok = await checkWebhookDestination('https://ok.example.com/hook', policy);
    expect(ok).toMatchObject({ address: '93.184.216.34', family: 4 });
  });
});

describe('sendWebhookRequest', () => {
  let server: http.Server;
  let port = 0;
  const seen: Array<{ host: string | undefined; path: string | undefined }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ host: req.headers.host, path: req.url });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/target` });
        res.end();
        return;
      }
      if (req.url === '/slow') {
        setTimeout(() => res.end('late'), 2_000).unref();
        return;
      }
      if (req.url === '/large') {
        res.end('x'.repeat(100_000));
        return;
      }
      req.resume();
      req.on('end', () => res.end('ok'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function destination(path: string, hostname = 'hooks.example.com') {
    // The URL names a hostname that does not resolve; the vetted address is
    // what the socket actually connects to.
    return { url: new URL(`http://${hostname}:${port}${path}`), address: '127.0.0.1', family: 4 as const };
  }

  it('connects to the pinned, vetted address while keeping the original Host header', async () => {
    const response = await sendWebhookRequest({
      destination: destination('/pinned?q=1'),
      headers: { 'content-type': 'application/json' },
      body: '{}',
      timeoutMs: 2_000,
      maxPreviewBytes: 100,
    });
    expect(response).toEqual({ status: 200, bodyPreview: 'ok' });
    expect(seen.at(-1)).toEqual({ host: `hooks.example.com:${port}`, path: '/pinned?q=1' });
  });

  it('never follows redirects', async () => {
    const before = seen.length;
    const response = await sendWebhookRequest({
      destination: destination('/redirect'),
      headers: {},
      body: '{}',
      timeoutMs: 2_000,
      maxPreviewBytes: 100,
    });
    expect(response.status).toBe(302);
    expect(seen.slice(before).map((entry) => entry.path)).toEqual(['/redirect']);
  });

  it('bounds the whole exchange by the timeout', async () => {
    const started = Date.now();
    await expect(
      sendWebhookRequest({ destination: destination('/slow'), headers: {}, body: '{}', timeoutMs: 200, maxPreviewBytes: 100 }),
    ).rejects.toMatchObject({ name: 'WebhookRequestError', timedOut: true });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('caps the response body preview', async () => {
    const response = await sendWebhookRequest({
      destination: destination('/large'),
      headers: {},
      body: '{}',
      timeoutMs: 2_000,
      maxPreviewBytes: 50,
    });
    expect(response.bodyPreview).toHaveLength(50);
  });

  it('reports a refused connection as a network error', async () => {
    await expect(
      sendWebhookRequest({
        destination: { url: new URL('http://hooks.example.com:1/x'), address: '127.0.0.1', family: 4 },
        headers: {},
        body: '{}',
        timeoutMs: 2_000,
        maxPreviewBytes: 50,
      }),
    ).rejects.toBeInstanceOf(WebhookRequestError);
  });
});
