import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Vite/esbuild needs an explicit JSX transform for tests — the project's
  // own tsconfig.json sets `jsx: "preserve"` because Next.js applies its
  // own SWC-based JSX transform at build time, which vitest never runs.
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/setup.ts'],
    // Default NEXT_PUBLIC_ values so components reading them (e.g.
    // connect-with-meta-card.tsx's Facebook JS SDK config) see a normal
    // "configured" state by default; individual tests override via
    // vi.stubEnv/vi.unstubAllEnvs to exercise the unconfigured case.
    env: {
      NEXT_PUBLIC_META_APP_ID: 'test-meta-app-id',
      NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID: 'test-meta-config-id',
      NEXT_PUBLIC_META_GRAPH_API_VERSION: 'v21.0',
    },
  },
});
