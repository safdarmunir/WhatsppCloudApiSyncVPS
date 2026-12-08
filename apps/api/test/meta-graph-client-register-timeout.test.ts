// Regression coverage for the Hosted Embedded Signup failure where
// `POST /{phone-number-id}/register` was aborted client-side after the
// generic 15s Meta timeout while Meta went on to complete the registration
// (setting that attempt's two-step-verification PIN), so the retry — with a
// freshly generated PIN — failed with #133005 "Two step verification PIN
// Mismatch". Exercises HttpMetaGraphClient directly with a stubbed global
// fetch and fake timers: no network, no real waiting.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HttpMetaGraphClient,
  META_MEDIA_TIMEOUT_MS,
  META_REGISTER_TIMEOUT_MS,
  META_REQUEST_TIMEOUT_MS,
  META_TIMEOUT_STATUS,
  MetaApiError,
} from '../src/whatsapp/meta-graph-client';

const client = new HttpMetaGraphClient({
  graphApiVersion: 'v21.0',
  appId: 'test-meta-app-id',
  appSecret: 'test-meta-app-secret',
});

interface Tracked<T> {
  settled: boolean;
  value?: T;
  error?: unknown;
}

/** Observes a promise's outcome without letting an early rejection go unhandled. */
function track<T>(promise: Promise<T>): Tracked<T> {
  const state: Tracked<T> = { settled: false };
  promise.then(
    (value) => {
      state.settled = true;
      state.value = value;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

/**
 * A fetch that answers only after `delayMs` of (fake) time and honours its
 * abort signal exactly like the real one — rejecting with the signal's reason.
 * `delayMs: null` never answers at all.
 */
function stubSlowFetch(delayMs: number | null, response: () => Response) {
  const fetchMock = vi.fn(
    (_input: string | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = delayMs === null ? undefined : setTimeout(() => resolve(response()), delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('HttpMetaGraphClient timeouts — phone-number registration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Node's AbortSignal.timeout runs on an internal timer fake timers cannot
    // reach; re-implement it on the (faked) global setTimeout with the same
    // TimeoutError reason so metaFetch's real classification path is used.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
        ms,
      );
      return controller.signal;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps the generic and media timeouts unchanged and gives /register a strictly longer ceiling', () => {
    expect(META_REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(META_MEDIA_TIMEOUT_MS).toBe(60_000);
    expect(META_REGISTER_TIMEOUT_MS).toBe(300_000);
    expect(META_REGISTER_TIMEOUT_MS).toBeGreaterThan(META_REQUEST_TIMEOUT_MS);
  });

  it.each([
    ['just past the generic 15s timeout', 15_001],
    ['20s — the production regression', 20_000],
    ['two minutes', 120_000],
  ])('a slow /register (%s) is not aborted and completes successfully', async (_label, delayMs) => {
    const fetchMock = stubSlowFetch(delayMs, () => jsonResponse({ success: true }));

    const outcome = track(client.registerPhoneNumber('1234567890', 'token-value', '123456'));

    // The exact point the old code gave up: still in flight, not failed.
    await vi.advanceTimersByTimeAsync(META_REQUEST_TIMEOUT_MS);
    expect(outcome.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(delayMs - META_REQUEST_TIMEOUT_MS);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeUndefined();

    expect(AbortSignal.timeout).toHaveBeenCalledWith(META_REGISTER_TIMEOUT_MS);
    // Request shape is unchanged.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://graph.facebook.com/v21.0/1234567890/register');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ messaging_product: 'whatsapp', pin: '123456' });
    expect(init?.signal?.aborted).toBe(false);
  });

  it('/register is still bounded: a Meta call that never answers fails with the same classified timeout error at META_REGISTER_TIMEOUT_MS', async () => {
    stubSlowFetch(null, () => jsonResponse({ success: true }));

    const outcome = track(client.registerPhoneNumber('1234567890', 'token-value', '123456'));

    await vi.advanceTimersByTimeAsync(META_REGISTER_TIMEOUT_MS - 1);
    expect(outcome.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(MetaApiError);
    const error = outcome.error as MetaApiError;
    expect(error.statusCode).toBe(META_TIMEOUT_STATUS);
    expect(error.isTimeout).toBe(true);
    expect(error.message).toBe('Meta did not respond within 300s.');
  });

  it("/register still surfaces Meta's own error response unchanged (e.g. #133005)", async () => {
    stubSlowFetch(20_000, () =>
      jsonResponse({ error: { message: '(#133005) Two step verification PIN Mismatch' } }, 400),
    );

    const outcome = track(client.registerPhoneNumber('1234567890', 'token-value', '123456'));
    await vi.advanceTimersByTimeAsync(20_000);

    expect(outcome.error).toBeInstanceOf(MetaApiError);
    expect((outcome.error as MetaApiError).statusCode).toBe(400);
    expect((outcome.error as MetaApiError).message).toBe('(#133005) Two step verification PIN Mismatch');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['getPhoneNumberDetails', () => client.getPhoneNumberDetails('1234567890', 'token-value')],
    ['listPhoneNumbers', () => client.listPhoneNumbers('9876543210', 'token-value')],
    ['subscribeAppToWaba', () => client.subscribeAppToWaba('9876543210', 'token-value')],
  ])('the other Hosted Embedded Signup calls keep the 15s timeout (%s)', async (_name, call) => {
    stubSlowFetch(20_000, () => jsonResponse({ data: [] }));

    const outcome = track(call());
    await vi.advanceTimersByTimeAsync(META_REQUEST_TIMEOUT_MS);

    expect(AbortSignal.timeout).toHaveBeenCalledWith(META_REQUEST_TIMEOUT_MS);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(MetaApiError);
    expect((outcome.error as MetaApiError).statusCode).toBe(META_TIMEOUT_STATUS);
    expect((outcome.error as MetaApiError).message).toBe('Meta did not respond within 15s.');
  });
});
