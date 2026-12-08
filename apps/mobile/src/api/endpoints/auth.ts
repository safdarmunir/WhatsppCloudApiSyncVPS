import type { RequestActor } from '@cloudvision/shared/tenant';
import { apiRequest } from '../client';

export interface LoginResponse {
  userId: string;
  token: string;
  expiresAt: string;
}

export interface MeResponse {
  user: {
    id: string;
    email: string;
    displayName: string | null;
    isPlatformAdministrator: boolean;
    platformRole: 'USER' | 'SUPER_ADMIN';
  };
  tenant: RequestActor['tenant'];
}

export function login(email: string, password: string): Promise<LoginResponse> {
  // The mobile client only ever calls login with the X-Client-Type header
  // already attached by apiRequest, so it always gets `token` back — the
  // route otherwise returns just { userId } for the web client (see
  // apps/api/src/auth/auth.controller.ts).
  return apiRequest<LoginResponse>('/auth/login', { method: 'POST', body: { email, password } });
}

/** GET /auth/me — used both for post-login identity fetch and session restoration on launch. */
export function me(options: { skipUnauthorizedHandler?: boolean } = {}): Promise<MeResponse> {
  return apiRequest<MeResponse>('/auth/me', { skipUnauthorizedHandler: options.skipUnauthorizedHandler });
}

export function logout(): Promise<{ ok: true }> {
  return apiRequest<{ ok: true }>('/auth/logout', { method: 'POST', skipUnauthorizedHandler: true });
}

/**
 * Slides the current session's expiry forward — see
 * apps/api/src/auth/auth.service.ts's refreshSession. Never rotates the
 * token itself, so callers only need to persist the returned `expiresAt`
 * (see src/auth/auth-context.tsx's foreground refresh). `skipUnauthorizedHandler`
 * is set because a failed refresh (session genuinely expired/revoked) is
 * expected to happen occasionally in the background — the next real API
 * call the user triggers is what should surface the "signed out" state,
 * not a silent background timer.
 */
export function refresh(): Promise<{ expiresAt: string }> {
  return apiRequest<{ expiresAt: string }>('/auth/refresh', { method: 'POST', skipUnauthorizedHandler: true });
}
