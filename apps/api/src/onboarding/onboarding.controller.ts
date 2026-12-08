import { Controller, Get, UseGuards } from '@nestjs/common';
import type { RequestActor } from '@cloudvision/shared';
import { SessionGuard } from '../common/session.guard';
import { CurrentActor } from '../common/current-actor.decorator';
import { OnboardingService } from './onboarding.service';

@Controller('onboarding')
@UseGuards(SessionGuard)
export class OnboardingController {
  public constructor(private readonly onboardingService: OnboardingService) {}

  /**
   * Deliberately does not require TenantRequiredGuard — a freshly-created
   * signup session already has a tenant, but a pure platform-level account
   * (a seeded SUPER_ADMIN with no workspace) must still get a sane
   * "nothing to onboard" answer instead of a 409.
   */
  @Get('status')
  public async getStatus(@CurrentActor() actor: RequestActor) {
    return this.onboardingService.getStatus(
      actor.tenant?.organizationId ?? null,
      actor.tenant?.companyId ?? null,
      actor.identity.reviewerBypass,
    );
  }
}
