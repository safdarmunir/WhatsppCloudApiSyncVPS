import { defineConfig } from 'vitest/config';
import swc from 'unplugin-swc';

export default defineConfig({
  plugins: [
    // NestJS's constructor-based DI reads TypeScript's emitDecoratorMetadata
    // output (design:paramtypes). Vitest's default esbuild transform does
    // not emit that metadata, which silently breaks injection (dependencies
    // resolve as undefined). SWC does support it — this is the standard
    // fix for testing NestJS apps under Vitest.
    swc.vite({
      module: { type: 'es6' },
    }),
  ],
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 20000,
    hookTimeout: 30000,
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/setup-env.ts'],
    // Integration tests share one Postgres database; run sequentially to
    // avoid cross-file races. Fixtures still use random per-test data so
    // tests remain independent.
    fileParallelism: false,
  },
});
