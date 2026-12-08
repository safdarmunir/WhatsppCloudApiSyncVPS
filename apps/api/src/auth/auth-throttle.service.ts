import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../common/redis.service';

/**
 * Brute-force protection for the credential-checking auth routes (P0-2).
 *
 * This deliberately counts **failed** attempts rather than total requests,
 * which is what makes it safe to run at a low threshold: a legitimate user
 * who signs in successfully clears their own counters immediately, so a
 * shared office IP or a user with a typo is never locked out by ordinary
 * use. RateLimitGuard still sits in front of these routes as a coarse
 * volumetric cap; the two are complementary layers of the same defence, not
 * competing rate-limit systems.
 *
 * Two independent counters are tracked per attempt:
 *   - by email    — stops a password-spray against one specific account.
 *   - by IP       — stops credential stuffing that rotates through many
 *                   accounts from one source.
 *
 * Both use the same escalating lockout ladder, so a persistent attacker
 * faces rapidly-growing delays while a genuine user who mistypes twice
 * notices nothing.
 *
 * ## Storage (Phase 3)
 * Counters and lockouts live in Redis, so the thresholds hold across every
 * API replica and survive a process restart. Every key carries a TTL, so the
 * keyspace cannot grow without bound under an attack that cycles addresses.
 *
 * When Redis is unreachable the service degrades to the per-process map below
 * rather than skipping the check. That is a real reduction in protection, not
 * an authentication bypass: this class can only ever deny a request, never
 * grant one, and password verification is unaffected. See assertNotLockedOut.
 */

interface AttemptRecord {
  failures: number;
  /** Epoch ms until which this key is locked out; 0 when not locked. */
  lockedUntil: number;
  /** Epoch ms after which an idle record may be pruned. */
  expiresAt: number;
}

/**
 * Failure count -> lockout duration. A user who mistypes once or twice is
 * never delayed; sustained guessing escalates quickly to an hour.
 */
const EMAIL_LOCKOUT_LADDER: ReadonlyArray<{ failures: number; lockSeconds: number }> = [
  { failures: 5, lockSeconds: 60 },
  { failures: 10, lockSeconds: 5 * 60 },
  { failures: 15, lockSeconds: 15 * 60 },
  { failures: 20, lockSeconds: 60 * 60 },
];

/**
 * Higher thresholds than per-email: many legitimate users can share one
 * egress IP (office NAT, mobile carrier CGNAT), so this layer only trips on
 * volumes no shared office would produce.
 */
const IP_LOCKOUT_LADDER: ReadonlyArray<{ failures: number; lockSeconds: number }> = [
  { failures: 25, lockSeconds: 60 },
  { failures: 50, lockSeconds: 5 * 60 },
  { failures: 100, lockSeconds: 30 * 60 },
];

/** An idle record is forgotten after this long, so a mistyped password never has lasting effect. */
const RECORD_TTL_MS = 60 * 60 * 1000;

/**
 * Hard ceiling on tracked keys. Without it, an attacker cycling random
 * email addresses would grow this map without bound — turning a protection
 * into a memory-exhaustion vector.
 */
const MAX_TRACKED_KEYS = 20_000;

function lockSecondsFor(
  failures: number,
  ladder: ReadonlyArray<{ failures: number; lockSeconds: number }>,
): number {
  let seconds = 0;
  for (const step of ladder) {
    if (failures >= step.failures) seconds = step.lockSeconds;
  }
  return seconds;
}

@Injectable()
export class AuthThrottleService {
  private readonly logger = new Logger(AuthThrottleService.name);
  /**
   * Local fallback, used only while Redis is unreachable. This is the exact
   * Phase 1 implementation, kept as the degraded mode rather than removed.
   */
  private readonly records = new Map<string, AttemptRecord>();

  public constructor(private readonly redis: RedisService) {}

  /** Namespaced so clearing app keys never touches BullMQ state. */
  private redisKey(key: string): string {
    return `auththrottle:${key}`;
  }

  private lockKey(key: string): string {
    return `auththrottle:lock:${key}`;
  }

  /**
   * Throws 429 when either the account or the source IP is currently locked
   * out. Called *before* the password is verified, so a locked-out caller
   * never reaches the (deliberately expensive) scrypt comparison — this is
   * what stops the password hash from becoming a CPU-exhaustion vector.
   *
   * The message is identical whether or not the account exists, preserving
   * the login route's existing no-account-enumeration property.
   */
  public async assertNotLockedOut(email: string, ipAddress: string | undefined): Promise<void> {
    const now = Date.now();
    const keys = this.keysFor(email, ipAddress);

    // Shared state is authoritative whenever Redis is reachable, so the
    // thresholds below hold across every API replica rather than per process.
    const ttls = await this.redis.tryRun(async (client) => {
      const pipeline = client.pipeline();
      for (const key of keys) pipeline.pttl(this.lockKey(key));
      const results = await pipeline.exec();
      return (results ?? []).map(([, value]) => (typeof value === 'number' ? value : -2));
    });

    if (ttls) {
      for (const remainingMs of ttls) {
        if (remainingMs > 0) this.throwLocked(Math.ceil(remainingMs / 1000));
      }
      return;
    }

    // Degraded: Redis unavailable. Fall back to the per-process counters
    // rather than skipping the check.
    //
    // This is a real reduction in protection (thresholds become per-replica)
    // but it is NOT an authentication bypass: this service can only ever deny
    // a request, never grant one, and the password verification that follows
    // is untouched. Failing closed instead would turn a Redis blip into a
    // total sign-in outage, which is strictly worse for the same threat.
    for (const key of keys) {
      const record = this.records.get(key);
      if (record && record.lockedUntil > now) {
        this.throwLocked(Math.max(1, Math.ceil((record.lockedUntil - now) / 1000)));
      }
    }
  }

  private throwLocked(retryAfterSeconds: number): never {
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: 'Too many failed sign-in attempts. Please wait before trying again.',
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Records one failed credential check. Called for unknown emails too —
   * not doing so would let an attacker probe which addresses exist by
   * observing which ones can be locked out.
   */
  public async recordFailure(email: string, ipAddress: string | undefined): Promise<void> {
    const now = Date.now();
    this.prune(now);

    // The local fallback is always maintained, so a Redis outage that begins
    // mid-attack does not reset protection to zero.
    this.bump(this.emailKey(email), now, EMAIL_LOCKOUT_LADDER);
    if (ipAddress) this.bump(this.ipKey(ipAddress), now, IP_LOCKOUT_LADDER);

    await this.bumpRedis(this.emailKey(email), EMAIL_LOCKOUT_LADDER);
    if (ipAddress) await this.bumpRedis(this.ipKey(ipAddress), IP_LOCKOUT_LADDER);
  }

  /**
   * Increments the shared counter and applies the same lockout ladder.
   *
   * Every key carries a TTL, so Redis cannot grow without bound even under an
   * attack that cycles through millions of distinct addresses: idle counters
   * simply expire. This replaces the Phase 1 in-memory map's explicit
   * MAX_TRACKED_KEYS ceiling.
   */
  private async bumpRedis(
    key: string,
    ladder: ReadonlyArray<{ failures: number; lockSeconds: number }>,
  ): Promise<void> {
    await this.redis.tryRun(async (client) => {
      const counterKey = this.redisKey(key);
      const failures = await client.incr(counterKey);
      await client.pexpire(counterKey, RECORD_TTL_MS);

      const lockSeconds = lockSecondsFor(failures, ladder);
      if (lockSeconds > 0) {
        await client.set(this.lockKey(key), String(failures), 'EX', lockSeconds);
      }
      return failures;
    });
  }

  /** Clears both counters after a genuine sign-in, so honest users never accumulate a lockout. */
  public async recordSuccess(email: string, ipAddress: string | undefined): Promise<void> {
    const keys = this.keysFor(email, ipAddress);
    for (const key of keys) this.records.delete(key);

    await this.redis.tryRun(async (client) => {
      const pipeline = client.pipeline();
      for (const key of keys) {
        pipeline.del(this.redisKey(key));
        pipeline.del(this.lockKey(key));
      }
      return pipeline.exec();
    });
  }

  private bump(
    key: string,
    now: number,
    ladder: ReadonlyArray<{ failures: number; lockSeconds: number }>,
  ): void {
    const existing = this.records.get(key);
    const failures = (existing && existing.expiresAt > now ? existing.failures : 0) + 1;
    const lockSeconds = lockSecondsFor(failures, ladder);

    this.records.set(key, {
      failures,
      lockedUntil: lockSeconds > 0 ? now + lockSeconds * 1000 : (existing?.lockedUntil ?? 0),
      expiresAt: now + RECORD_TTL_MS,
    });
  }

  private keysFor(email: string, ipAddress: string | undefined): string[] {
    const keys = [this.emailKey(email)];
    if (ipAddress) keys.push(this.ipKey(ipAddress));
    return keys;
  }

  private emailKey(email: string): string {
    return `email:${email.trim().toLowerCase()}`;
  }

  private ipKey(ipAddress: string): string {
    return `ip:${ipAddress}`;
  }

  /**
   * Drops expired records, and — if the map is still over the ceiling —
   * the oldest-expiring entries. Map preserves insertion order, so the
   * first entries are the least recently written.
   */
  private prune(now: number): void {
    for (const [key, record] of this.records) {
      if (record.expiresAt <= now && record.lockedUntil <= now) {
        this.records.delete(key);
      }
    }
    if (this.records.size <= MAX_TRACKED_KEYS) return;
    const overBy = this.records.size - MAX_TRACKED_KEYS;
    let removed = 0;
    for (const key of this.records.keys()) {
      if (removed >= overBy) break;
      this.records.delete(key);
      removed += 1;
    }
  }

  /**
   * Test-only escape hatch so lockout state never leaks between test cases.
   * Clears the local fallback and the shared Redis keys — the API suite runs
   * every file against one Redis instance.
   */
  public async resetForTests(): Promise<void> {
    this.records.clear();
    await this.redis.tryRun(async (client) => {
      const keys = await client.keys('auththrottle:*');
      if (keys.length > 0) await client.del(...keys);
      return keys.length;
    });
  }
}
