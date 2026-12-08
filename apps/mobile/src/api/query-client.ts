import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './client';
import { PERSISTED_QUERY_MAX_AGE_MS } from './persister';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount, error) => {
          // 401s are handled globally (see setUnauthorizedHandler in
          // auth-context.tsx) and 4xx client errors never succeed on retry —
          // only retry on network failures / 5xx, and only twice.
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
          return failureCount < 2;
        },
        staleTime: 15_000,
        // Must be >= the persister's maxAge (see persister.ts) — react-query
        // garbage-collects data from memory on this timer regardless of
        // whether it's been persisted, so a shorter gcTime would silently
        // defeat offline persistence for anything not actively on screen.
        gcTime: PERSISTED_QUERY_MAX_AGE_MS,
      },
      mutations: {
        retry: false,
      },
    },
  });
}
