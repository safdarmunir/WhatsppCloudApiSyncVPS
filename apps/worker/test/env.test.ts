import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../src/env';

const BASE_ENV = {
  REDIS_URL: 'redis://localhost:6379',
  API_INTERNAL_URL: 'http://localhost:4100',
  INTERNAL_WORKER_SECRET: 'a'.repeat(32),
};

describe('worker env', () => {
  const original = { ...process.env };

  beforeEach(() => {
    resetEnvCacheForTests();
    process.env = { ...original, ...BASE_ENV };
  });

  afterEach(() => {
    resetEnvCacheForTests();
    process.env = original;
  });

  it('loads successfully with API_INTERNAL_URL and a long enough INTERNAL_WORKER_SECRET', () => {
    const env = loadEnv();
    expect(env.API_INTERNAL_URL).toBe(BASE_ENV.API_INTERNAL_URL);
    expect(env.INTERNAL_WORKER_SECRET).toBe(BASE_ENV.INTERNAL_WORKER_SECRET);
  });

  it('fails fast when API_INTERNAL_URL is missing', () => {
    delete process.env.API_INTERNAL_URL;
    expect(() => loadEnv()).toThrow(/API_INTERNAL_URL/);
  });

  it('fails fast when INTERNAL_WORKER_SECRET is missing or too short', () => {
    delete process.env.INTERNAL_WORKER_SECRET;
    expect(() => loadEnv()).toThrow(/INTERNAL_WORKER_SECRET/);

    resetEnvCacheForTests();
    process.env.INTERNAL_WORKER_SECRET = 'too-short';
    expect(() => loadEnv()).toThrow(/INTERNAL_WORKER_SECRET/);
  });

  it('requires a 32+ character INTERNAL_WORKER_SECRET when NODE_ENV=production, matching apps/api', () => {
    process.env.NODE_ENV = 'production';
    process.env.INTERNAL_WORKER_SECRET = 'a'.repeat(31);
    expect(() => loadEnv()).toThrow(
      /INTERNAL_WORKER_SECRET must be at least 32 characters when NODE_ENV=production/,
    );

    resetEnvCacheForTests();
    process.env.INTERNAL_WORKER_SECRET = 'a'.repeat(32);
    expect(loadEnv().INTERNAL_WORKER_SECRET).toHaveLength(32);
  });

  it('keeps the 16 character minimum outside production', () => {
    for (const nodeEnv of ['development', 'test']) {
      resetEnvCacheForTests();
      process.env.NODE_ENV = nodeEnv;
      process.env.INTERNAL_WORKER_SECRET = 'a'.repeat(16);
      expect(loadEnv().INTERNAL_WORKER_SECRET).toHaveLength(16);
    }
  });

  it('never includes the secret value in a validation error', () => {
    process.env.NODE_ENV = 'production';
    process.env.INTERNAL_WORKER_SECRET = 'distinctive-secret-value';
    let message = '';
    try {
      loadEnv();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/INTERNAL_WORKER_SECRET/);
    expect(message).not.toContain('distinctive-secret-value');
  });
});
