import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { AuthThrottleService } from '../src/auth/auth-throttle.service';
import { createTestApp, getPrisma, seedOrgWithUser, TEST_PASSWORD } from './helpers';

/**
 * P0-2 regression suite.
 *
 * The fresh production audit drove 25 consecutive failed logins against a
 * live instance and received 25 x HTTP 401 with no 429 and no lockout —
 * unlimited credential stuffing, and (because scrypt is deliberately
 * expensive) a CPU-exhaustion vector on a 2-vCPU host at the same time.
 * These tests pin the fixed behaviour.
 */
describe('Auth brute-force protection', () => {
  let app: INestApplication;
  let throttle: AuthThrottleService;

  beforeAll(async () => {
    app = await createTestApp();
    throttle = app.get(AuthThrottleService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    // Every request in this file originates from the same loopback address,
    // so the per-IP counter would otherwise carry across cases and lock out
    // later tests for reasons unrelated to what they assert. Now awaited:
    // the counters live in Redis (Phase 3), so the reset is asynchronous.
    await throttle.resetForTests();
  });

  async function seedUser() {
    return seedOrgWithUser(getPrisma(app), 'VIEWER');
  }

  function login(email: string, password: string) {
    return request(app.getHttpServer()).post('/auth/login').send({ email, password });
  }

  it('eventually returns 429 for repeated failed logins — the exact scenario the audit found unprotected', async () => {
    const member = await seedUser();

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const res = await login(member.email, 'definitely-not-the-password');
      statuses.push(res.status);
    }

    // The audit observed 25 x 401 and zero 429.
    expect(statuses).toContain(429);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    expect(statuses.filter((status) => status === 401).length).toBeLessThan(25);
    // The first few attempts must still behave normally — a user who
    // mistypes once is not locked out.
    expect(statuses[0]).toBe(401);
  });

  it('returns a generic 429 with a retry hint, never revealing whether the account exists', async () => {
    const member = await seedUser();

    let lockedResponse: request.Response | undefined;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await login(member.email, 'definitely-not-the-password');
      if (res.status === 429) {
        lockedResponse = res;
        break;
      }
    }

    expect(lockedResponse).toBeDefined();
    expect(lockedResponse!.body.message).toMatch(/too many failed sign-in attempts/i);
    expect(lockedResponse!.body.retryAfterSeconds).toBeGreaterThan(0);
    // Must not leak account existence, the password, or any credential.
    expect(JSON.stringify(lockedResponse!.body)).not.toContain(member.email);
    expect(JSON.stringify(lockedResponse!.body)).not.toContain(TEST_PASSWORD);
  });

  it('throttles an unknown email too, so the lockout itself cannot be used to enumerate accounts', async () => {
    const unknownEmail = `definitely-no-such-user-${Date.now()}@example.com`;

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await login(unknownEmail, 'whatever-password');
      statuses.push(res.status);
    }

    expect(statuses).toContain(429);
  });

  it('does NOT bypass authentication — while locked out, even the correct password is refused', async () => {
    const member = await seedUser();

    for (let attempt = 0; attempt < 10; attempt += 1) {
      await login(member.email, 'definitely-not-the-password');
    }

    const res = await login(member.email, TEST_PASSWORD);
    expect(res.status).toBe(429);
    // Critically: no session is issued and no cookie is set.
    expect(res.body.userId).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('lets a legitimate user sign in normally — protection never blocks a correct first attempt', async () => {
    const member = await seedUser();

    const res = await login(member.email, TEST_PASSWORD);

    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(member.userId);
    const setCookie = res.headers['set-cookie'];
    expect(setCookie).toBeDefined();
  });

  it('a successful sign-in clears the counter, so an honest mistyped password leaves no residue', async () => {
    const member = await seedUser();

    // Two mistypes — below the lockout threshold.
    await login(member.email, 'wrong-1');
    await login(member.email, 'wrong-2');

    const success = await login(member.email, TEST_PASSWORD);
    expect(success.status).toBe(200);

    // Because the successful login reset the counter, the next few failures
    // start from zero rather than resuming near the threshold.
    const afterReset = await login(member.email, 'wrong-3');
    expect(afterReset.status).toBe(401);
    const stillNotLocked = await login(member.email, 'wrong-4');
    expect(stillNotLocked.status).toBe(401);
  });

  it('locks each account independently — one account under attack never blocks a different user', async () => {
    const victim = await seedUser();
    const bystander = await seedUser();

    for (let attempt = 0; attempt < 10; attempt += 1) {
      await login(victim.email, 'definitely-not-the-password');
    }

    const victimRes = await login(victim.email, TEST_PASSWORD);
    expect(victimRes.status).toBe(429);

    const bystanderRes = await login(bystander.email, TEST_PASSWORD);
    expect(bystanderRes.status).toBe(200);
  });
});
