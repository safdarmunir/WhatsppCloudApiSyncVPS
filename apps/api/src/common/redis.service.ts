import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import IORedis from 'ioredis';
import { loadEnv } from '../env';

/**
 * Shared Redis client for request-path use (currently auth throttling).
 *
 * Deliberately NOT the BullMQ connection. BullMQ requires
 * `maxRetriesPerRequest: null`, which makes a command issued during a Redis
 * outage queue forever instead of failing — acceptable for a background job,
 * disastrous on the login path, where it would turn a Redis blip into a hung
 * request. This client is configured to fail fast so the caller can degrade
 * deliberately.
 */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: IORedis;
  private available = true;

  public constructor() {
    const env = loadEnv();
    this.client = new IORedis(env.REDIS_URL, {
      // Fail fast rather than queueing: a request-path command must return
      // (or error) quickly.
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 1_000,
      commandTimeout: 1_000,
      lazyConnect: false,
      retryStrategy: (times) => Math.min(times * 200, 5_000),
    });

    // Without a listener an ioredis 'error' is an unhandled event and takes
    // the process down.
    this.client.on('error', (error: Error) => {
      if (this.available) {
        this.logger.error(`Redis unavailable: ${error.message}`);
      }
      this.available = false;
    });
    this.client.on('ready', () => {
      if (!this.available) this.logger.log('Redis connection restored.');
      this.available = true;
    });
  }

  public isAvailable(): boolean {
    return this.available && this.client.status === 'ready';
  }

  /**
   * Runs a Redis operation, returning `null` if Redis is unavailable or the
   * command fails. Callers MUST treat `null` as "unknown" and degrade
   * explicitly rather than treating it as a negative answer.
   */
  public async tryRun<T>(operation: (client: IORedis) => Promise<T>): Promise<T | null> {
    if (!this.isAvailable()) return null;
    try {
      return await operation(this.client);
    } catch (error) {
      this.logger.warn(`Redis command failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  public async onModuleDestroy(): Promise<void> {
    this.client.disconnect();
  }
}
