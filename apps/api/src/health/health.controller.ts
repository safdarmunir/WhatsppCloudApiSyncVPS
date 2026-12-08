import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { loadEnv } from '../env';

@Controller('health')
export class HealthController {
  public constructor(private readonly prisma: PrismaService) {}

  @Get('live')
  public live() {
    return { status: 'ok' };
  }

  @Get('ready')
  public async ready() {
    const env = loadEnv();
    const checks: Record<string, 'ok' | 'error'> = { postgres: 'error', redis: 'error' };

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      checks.postgres = 'ok';
    } catch {
      checks.postgres = 'error';
    }

    const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
    try {
      await redis.connect();
      await redis.ping();
      checks.redis = 'ok';
    } catch {
      checks.redis = 'error';
    } finally {
      redis.disconnect();
    }

    const allOk = Object.values(checks).every((status) => status === 'ok');
    if (!allOk) {
      throw new ServiceUnavailableException({ status: 'error', checks });
    }
    return { status: 'ok', checks };
  }
}
