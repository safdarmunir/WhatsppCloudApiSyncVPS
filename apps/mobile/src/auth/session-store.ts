import * as SecureStore from 'expo-secure-store';

const SESSION_KEY = 'cloudvision.session.v1';

export interface StoredSession {
  token: string;
  expiresAt: string;
  userId: string;
}

function isStoredSession(value: unknown): value is StoredSession {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.token === 'string' &&
    typeof record.expiresAt === 'string' &&
    typeof record.userId === 'string'
  );
}

/** Returns null for anything unusable (missing, corrupt, wrong shape) rather than throwing — callers always just fall back to "signed out". */
export async function readSession(): Promise<StoredSession | null> {
  const raw = await SecureStore.getItemAsync(SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStoredSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeSession(session: StoredSession): Promise<void> {
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
}

/**
 * Persists a new expiry for the currently-stored session (see
 * POST /auth/refresh, which slides expiry forward without rotating the
 * token) — a no-op if nothing is stored, which just means a concurrent
 * logout already cleared it.
 */
export async function updateSessionExpiresAt(expiresAt: string): Promise<void> {
  const stored = await readSession();
  if (!stored) return;
  await writeSession({ ...stored, expiresAt });
}

export async function clearSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}

export function isSessionExpired(session: StoredSession, now: Date = new Date()): boolean {
  return new Date(session.expiresAt).getTime() <= now.getTime();
}
