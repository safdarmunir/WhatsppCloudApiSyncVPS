import { BadRequestException, Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import type { RequestActor } from '@cloudvision/shared';
import { CurrentActor } from '../common/current-actor.decorator';
import { SessionGuard } from '../common/session.guard';
import { DevicesService } from './devices.service';

/**
 * User-level (not tenant-scoped) — a device belongs to a person, mirrors
 * /auth/me and /onboarding/status which are also SessionGuard-only. Body
 * validation lives locally rather than in @cloudvision/shared since nothing
 * else needs this schema.
 */
const registerPushTokenSchema = z.object({
  expoPushToken: z.string().min(1).max(200),
  platform: z.enum(['ios', 'android']),
});

@Controller('devices')
@UseGuards(SessionGuard)
export class DevicesController {
  public constructor(private readonly devicesService: DevicesService) {}

  @Post('push-token')
  @HttpCode(200)
  public async registerPushToken(@Body() body: unknown, @CurrentActor() actor: RequestActor) {
    const parsed = registerPushTokenSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('expoPushToken and platform (ios|android) are required.');
    }

    const result = await this.devicesService.registerPushToken(
      actor.identity.userId,
      parsed.data.expoPushToken,
      parsed.data.platform,
    );

    return { registered: true, id: result.id };
  }
}
