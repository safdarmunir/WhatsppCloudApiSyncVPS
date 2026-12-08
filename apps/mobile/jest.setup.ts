// @testing-library/react-native v12.4+ registers its jest matchers
// automatically — no separate extend-expect import needed.

// expo-secure-store has no in-memory fallback outside a real device/simulator
// — give every test a working default so only auth-focused tests need to
// mock it explicitly with specific return values.
jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    getItemAsync: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    setItemAsync: jest.fn((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: jest.fn((key: string) => {
      store.delete(key);
      return Promise.resolve();
    }),
  };
});

// The real native module doesn't exist under Jest — this is the
// package's own documented mock (see
// https://react-native-async-storage.github.io/async-storage/docs/advanced/jest).
jest.mock('@react-native-async-storage/async-storage', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
