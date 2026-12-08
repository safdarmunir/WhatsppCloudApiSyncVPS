/**
 * Upper bound on any callback into apps/api.
 *
 * Without this a hung API held a dispatch slot forever: BullMQ keeps
 * renewing the lock of a handler that is still "running", so the job never
 * stalls and never retries — the campaign simply stops. A bounded failure
 * feeds the retry/backoff configured on the job instead.
 *
 * Generous relative to a tick's own work (one rate-limited batch, each Meta
 * call itself capped at 15s) so a legitimately busy tick is never cut off.
 */
export const API_CALLBACK_TIMEOUT_MS = 120_000;

export class ApiCallbackError extends Error {
  public constructor(
    message: string,
    public readonly statusCode: number | null,
  ) {
    super(message);
    this.name = 'ApiCallbackError';
  }
}

export type CallApi = (path: string, body?: unknown) => Promise<unknown>;

/**
 * Thin dispatcher only — the real logic (Prisma, credential decryption,
 * MetaGraphClient, webhook processing) lives entirely in apps/api, which
 * this calls back into over HTTP. A non-2xx response (or a network failure)
 * throws, which BullMQ records as a normal job failure and retries according
 * to the job's own attempts/backoff.
 *
 * Returns the parsed JSON response body, or null if there is none.
 */
export async function callApi(
  apiInternalUrl: string,
  secret: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${apiInternalUrl}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(API_CALLBACK_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new ApiCallbackError(`Callback ${path} timed out after ${API_CALLBACK_TIMEOUT_MS}ms.`, null);
    }
    // Never include the secret or full URL in the message.
    throw new ApiCallbackError(`Callback ${path} could not reach the API.`, null);
  }

  if (!response.ok) {
    throw new ApiCallbackError(`Callback ${path} failed with status ${response.status}.`, response.status);
  }

  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}
