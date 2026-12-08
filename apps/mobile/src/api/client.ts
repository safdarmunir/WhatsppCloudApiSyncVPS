import { API_BASE_URL } from '../lib/env';

export { API_BASE_URL };

export class ApiError extends Error {
  public readonly status: number;
  public readonly body: unknown;

  public constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** True for a failed fetch() itself (no connectivity) — distinct from a reachable server returning an error status. */
export function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 0;
}

let authToken: string | null = null;

/**
 * Fired once per invalid session (see the guard in `request` below) so a
 * single screen full of parallel requests doesn't fire the redirect-to-login
 * flow more than once. Wired up by AuthProvider (src/auth/auth-context.tsx),
 * not imported here, to keep this module React-free and easy to unit test.
 */
let unauthorizedHandler: (() => void) | null = null;
let hasHandledUnauthorized = false;

export function setAuthToken(token: string | null): void {
  authToken = token;
  if (token) hasHandledUnauthorized = false;
}

export function getAuthToken(): string | null {
  return authToken;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/** Test-only: resets the module-level singletons between test files. */
export function resetApiClientForTests(): void {
  authToken = null;
  unauthorizedHandler = null;
  hasHandledUnauthorized = false;
}

export type QueryValue = string | number | boolean | undefined;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, QueryValue>;
  /** GET /auth/me during session restore handles its own 401 — it must not also trigger the global redirect. */
  skipUnauthorizedHandler?: boolean;
}

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  let url = `${API_BASE_URL}${path}`;
  if (query) {
    const parts = Object.entries(query)
      .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    if (parts.length > 0) url += `?${parts.join('&')}`;
  }
  return url;
}

async function safeJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractMessage(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'message' in body) {
    const message = (body as { message?: unknown }).message;
    if (typeof message === 'string') return message;
    if (Array.isArray(message)) return message.filter((m) => typeof m === 'string').join(' ');
  }
  return undefined;
}

/**
 * The single funnel every endpoint module (src/api/endpoints/*) goes
 * through. Injects the bearer token + the X-Client-Type: mobile header (the
 * signal the API's login/signup routes use to also return the raw session
 * token in the body — see apps/api/src/auth/auth.controller.ts), and
 * centralizes 401 handling so it only ever fires once per invalid session
 * regardless of how many requests were in flight.
 */
export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, query, skipUnauthorizedHandler } = options;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Client-Type': 'mobile',
  };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  let response: Response;
  try {
    response = await fetch(buildUrl(path, query), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Network request failed. Check your connection and try again.');
  }

  if (response.status === 401) {
    if (!skipUnauthorizedHandler && !hasHandledUnauthorized) {
      hasHandledUnauthorized = true;
      unauthorizedHandler?.();
    }
    const errorBody = await safeJson(response);
    throw new ApiError(401, extractMessage(errorBody) ?? 'Not authenticated.', errorBody);
  }

  const responseBody = await safeJson(response);

  if (!response.ok) {
    throw new ApiError(
      response.status,
      extractMessage(responseBody) ?? `Request failed (${response.status}).`,
      responseBody,
    );
  }

  return responseBody as T;
}
