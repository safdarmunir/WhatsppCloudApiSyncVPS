import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export type DevicePlatformInput = 'ios' | 'android';

@Injectable()
export class DevicesService {
  public constructor(private readonly prisma: PrismaService) {}

  /**
   * Upserts by the token itself (unique) rather than by user+platform — the
   * same physical device's Expo push token can be re-registered by a
   * different user after a logout/login without leaving an orphaned row
   * behind, and re-registering just refreshes lastSeenAt/ownership.
   */
  public async registerPushToken(
    userId: string,
    expoPushToken: string,
    platform: DevicePlatformInput,
  ): Promise<{ id: string }> {
    const record = await this.prisma.pushToken.upsert({
      where: { expoPushToken },
      update: { userId, platform: platform.toUpperCase() as 'IOS' | 'ANDROID', lastSeenAt: new Date() },
      create: { userId, expoPushToken, platform: platform.toUpperCase() as 'IOS' | 'ANDROID' },
    });
    return { id: record.id };
  }
}
