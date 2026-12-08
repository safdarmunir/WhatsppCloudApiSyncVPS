import { render, screen, waitFor, act } from '@testing-library/react-native';
import { AppState, type AppStateStatus, type NativeEventSubscription } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { resetApiClientForTests } from '../../src/api/client';
import { renderWithAuth } from '../../test-utils/auth-harness';

const SESSION_KEY = 'cloudvision.session.v1';

jest.mock('../../src/api/endpoints', () => ({
  authApi: { me: jest.fn(), login: jest.fn(), logout: jest.fn(), refresh: jest.fn() },
  workspacesApi: { listWorkspaces: jest.fn(), selectWorkspace: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { authApi } = require('../../src/api/endpoints');

/** Captures the handler auth-context.tsx registers, so tests can fire a synthetic foreground transition without a real native AppState module. */
function mockAppStateListener() {
  let handler: ((state: AppStateStatus) => void) | null = null;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, callback) => {
    handler = callback;
    return { remove: jest.fn() } as unknown as NativeEventSubscription;
  });
  return {
    fire(state: AppStateStatus) {
      handler?.(state);
    },
  };
}

const READY_ME_RESPONSE = {
  user: { id: 'u1', email: 'a@example.com', displayName: null, isPlatformAdministrator: false, platformRole: 'USER' as const },
  tenant: { organizationId: 'o1', companyId: 'c1', organizationName: 'Org', companyName: 'Co', role: 'AGENT' as const },
};

async function seedReadySession() {
  await SecureStore.setItemAsync(
    SESSION_KEY,
    JSON.stringify({ token: 't', userId: 'u1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
  );
  authApi.me.mockResolvedValue(READY_ME_RESPONSE);
}

describe('token refresh on foreground', () => {
  beforeEach(async () => {
    resetApiClientForTests();
    jest.clearAllMocks();
    await SecureStore.deleteItemAsync(SESSION_KEY);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('calls POST /auth/refresh and persists the new expiresAt when the app returns to the foreground while signed in', async () => {
    await seedReadySession();
    const newExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    authApi.refresh.mockResolvedValue({ expiresAt: newExpiresAt });
    const appState = mockAppStateListener();

    render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));

    await act(async () => {
      appState.fire('active');
    });

    await waitFor(() => expect(authApi.refresh).toHaveBeenCalledTimes(1));
    await waitFor(async () => {
      const raw = await SecureStore.getItemAsync(SESSION_KEY);
      const stored = raw ? (JSON.parse(raw) as { expiresAt: string }) : null;
      expect(stored?.expiresAt).toBe(newExpiresAt);
    });
  });

  it('does not call refresh while signed out', async () => {
    const appState = mockAppStateListener();
    render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('signedOut'));

    await act(async () => {
      appState.fire('active');
    });

    expect(authApi.refresh).not.toHaveBeenCalled();
  });

  it('does not call refresh on a transition to background/inactive, only to active', async () => {
    await seedReadySession();
    const appState = mockAppStateListener();

    render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));

    await act(async () => {
      appState.fire('background');
    });
    await act(async () => {
      appState.fire('inactive');
    });

    expect(authApi.refresh).not.toHaveBeenCalled();
  });

  it('a failed background refresh does not sign the user out — the central 401 handler is what does that', async () => {
    await seedReadySession();
    authApi.refresh.mockRejectedValue(new Error('Network request failed.'));
    const appState = mockAppStateListener();

    render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));

    await act(async () => {
      appState.fire('active');
    });

    await waitFor(() => expect(authApi.refresh).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('status')).toHaveTextContent('ready');
  });
});
