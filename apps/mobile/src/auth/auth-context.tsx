import * as React from 'react';
import { AppState } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import type { TenantContext, WorkspaceSummary } from '@cloudvision/shared/tenant';
import { authApi, workspacesApi } from '../api/endpoints';
import type { MeResponse } from '../api/endpoints/auth';
import { ApiError, setAuthToken, setUnauthorizedHandler } from '../api/client';
import { clearSession, isSessionExpired, readSession, updateSessionExpiresAt, writeSession } from './session-store';

export type AuthStatus = 'loading' | 'signedOut' | 'needsWorkspace' | 'ready';

export interface AuthContextValue {
  status: AuthStatus;
  user: MeResponse['user'] | null;
  tenant: TenantContext | null;
  workspaces: WorkspaceSummary[];
  /** Non-null only while a request is in flight, for screens that want to show a spinner. */
  error: string | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  selectWorkspace: (organizationId: string, companyId: string) => Promise<void>;
  refreshWorkspaces: () => Promise<void>;
}

const AuthContext = React.createContext<AuthContextValue | null>(null);

/**
 * Every tenant-scoped screen relies entirely on this context's `tenant`
 * being the server's own view of the active workspace (set only via
 * POST /workspaces/select, which re-validates membership — see
 * apps/api/src/workspaces/workspaces.service.ts). The mobile app never
 * sends organizationId/companyId on any other request; it only reads
 * `tenant` here for display. Switching workspaces clears the entire
 * react-query cache so no screen can render a previous tenant's data.
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = React.useState<AuthStatus>('loading');
  const [user, setUser] = React.useState<MeResponse['user'] | null>(null);
  const [tenant, setTenant] = React.useState<TenantContext | null>(null);
  const [workspaces, setWorkspaces] = React.useState<WorkspaceSummary[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  const resetToSignedOut = React.useCallback(async () => {
    await clearSession();
    setAuthToken(null);
    queryClient.clear();
    setUser(null);
    setTenant(null);
    setWorkspaces([]);
    setStatus('signedOut');
  }, [queryClient]);

  const settleWorkspace = React.useCallback(
    async (meResponse: MeResponse) => {
      setUser(meResponse.user);
      if (meResponse.tenant) {
        setTenant(meResponse.tenant);
        setStatus('ready');
        return;
      }

      const list = await workspacesApi.listWorkspaces();
      setWorkspaces(list);
      if (list.length === 1) {
        const first = list[0]!;
        const { tenant: selected } = await workspacesApi.selectWorkspace(
          first.organizationId,
          first.companyId,
        );
        setTenant(selected);
        setStatus('ready');
      } else {
        setTenant(null);
        setStatus('needsWorkspace');
      }
    },
    [],
  );

  // Session restoration on launch — see src/auth/session-store.ts. A
  // stored token that's locally expired, or that the server no longer
  // considers valid (revoked, cleared DB, etc.), always falls back to
  // signedOut rather than throwing.
  React.useEffect(() => {
    let cancelled = false;

    async function restore() {
      const stored = await readSession();
      if (!stored || isSessionExpired(stored)) {
        if (stored) await clearSession();
        if (!cancelled) setStatus('signedOut');
        return;
      }

      setAuthToken(stored.token);
      try {
        const meResponse = await authApi.me({ skipUnauthorizedHandler: true });
        if (cancelled) return;
        await settleWorkspace(meResponse);
      } catch {
        if (!cancelled) await resetToSignedOut();
      }
    }

    restore();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Central 401 handler — wired once, fires for any request (not just the
  // ones this component itself makes) exactly once per invalid session.
  React.useEffect(() => {
    setUnauthorizedHandler(() => {
      resetToSignedOut();
    });
    return () => setUnauthorizedHandler(null);
  }, [resetToSignedOut]);

  // Token refresh: there is no separate refresh token — POST /auth/refresh
  // slides the *current* session's expiry forward (see
  // apps/api/src/auth/auth.service.ts) without rotating anything, so a
  // mobile user who opens the app at least once every SESSION_TTL_HOURS
  // never gets logged out just from time passing. Triggered on every
  // foreground transition rather than a background timer, since a
  // backgrounded/killed RN app has no reliable way to run JS on a schedule
  // anyway. Best-effort: a failed refresh does not sign the user out by
  // itself — the central 401 handler above is what does that, the moment a
  // real request proves the session is actually gone.
  React.useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextAppState) => {
      if (nextAppState !== 'active' || status !== 'ready') return;
      authApi
        .refresh()
        .then(({ expiresAt }) => updateSessionExpiresAt(expiresAt))
        .catch(() => {});
    });
    return () => subscription.remove();
  }, [status]);

  const login = React.useCallback(
    async (email: string, password: string) => {
      setError(null);
      try {
        const loginResponse = await authApi.login(email, password);
        await writeSession({
          token: loginResponse.token,
          expiresAt: loginResponse.expiresAt,
          userId: loginResponse.userId,
        });
        setAuthToken(loginResponse.token);
        const meResponse = await authApi.me({ skipUnauthorizedHandler: true });
        await settleWorkspace(meResponse);
      } catch (err) {
        setAuthToken(null);
        const message = err instanceof ApiError ? err.message : 'Unable to sign in. Please try again.';
        setError(message);
        throw err;
      }
    },
    [settleWorkspace],
  );

  const logout = React.useCallback(async () => {
    try {
      await authApi.logout();
    } catch {
      // Best-effort — the session is cleared locally regardless of whether
      // the server call succeeds (e.g. offline logout).
    }
    await resetToSignedOut();
  }, [resetToSignedOut]);

  const selectWorkspace = React.useCallback(
    async (organizationId: string, companyId: string) => {
      const { tenant: selected } = await workspacesApi.selectWorkspace(organizationId, companyId);
      queryClient.clear();
      setTenant(selected);
      setStatus('ready');
    },
    [queryClient],
  );

  const refreshWorkspaces = React.useCallback(async () => {
    const list = await workspacesApi.listWorkspaces();
    setWorkspaces(list);
  }, []);

  const value = React.useMemo<AuthContextValue>(
    () => ({ status, user, tenant, workspaces, error, login, logout, selectWorkspace, refreshWorkspaces }),
    [status, user, tenant, workspaces, error, login, logout, selectWorkspace, refreshWorkspaces],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = React.useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider.');
  }
  return context;
}
