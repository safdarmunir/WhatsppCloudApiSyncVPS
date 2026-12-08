import { Module } from '@nestjs/common';
import { OnboardingController } from './onboarding.controller';
import { OnboardingService } from './onboarding.service';

// Deliberately does not import AuthModule: SessionGuard/TenantRequiredGuard
// need no explicit provider registration to be usable via @UseGuards (both
// have only globally-available dependencies — see PrismaModule, which is
// @Global()). AuthModule imports *this* module (for the dev-only
// verify-email endpoint's onboarding recompute), so importing AuthModule
// here would create a cycle.
@Module({
  controllers: [OnboardingController],
  providers: [OnboardingService],
  exports: [OnboardingService],
})
export class OnboardingModule {}
