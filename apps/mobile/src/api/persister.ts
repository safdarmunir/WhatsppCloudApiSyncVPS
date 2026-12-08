import AsyncStorage from '@react-native-async-storage/async-storage';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';

/**
 * Backs Inbox/Contacts/Dashboard/Campaigns with the last data successfully
 * fetched, so a cold app launch with no connectivity still shows something
 * useful instead of an empty/error screen — see app/_layout.tsx's
 * PersistQueryClientProvider. AsyncStorage (not SecureStore) is
 * intentional: this is ordinary business data already visible on screen
 * while online, not a credential — the session token itself stays in
 * SecureStore (see src/auth/session-store.ts) and is never part of this
 * cache.
 */
export const asyncStoragePersister = createAsyncStoragePersister({
  storage: AsyncStorage,
  key: 'cloudvision.query-cache.v1',
});

/** How long persisted data is trusted on restore, and how long react-query keeps it in memory before garbage-collecting (see query-client.ts's gcTime) — kept equal so nothing is dropped from memory before it would have been persisted anyway. */
export const PERSISTED_QUERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
