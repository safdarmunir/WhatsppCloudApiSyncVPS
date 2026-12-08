import { asyncStoragePersister, PERSISTED_QUERY_MAX_AGE_MS } from '../../src/api/persister';

describe('asyncStoragePersister', () => {
  it('is configured with a persister object react-query-persist-client can use', () => {
    expect(asyncStoragePersister).toBeTruthy();
    expect(typeof asyncStoragePersister.persistClient).toBe('function');
    expect(typeof asyncStoragePersister.restoreClient).toBe('function');
    expect(typeof asyncStoragePersister.removeClient).toBe('function');
  });

  it('keeps the persisted-data max age in sync with a full day, matching query-client.ts gcTime', () => {
    expect(PERSISTED_QUERY_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });
});
