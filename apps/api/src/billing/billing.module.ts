import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { loadEnv } from '../env';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import {
  MANUAL_PAYMENT_INSTRUCTIONS,
  manualPaymentInstructionsFromEnv,
} from './manual-payment.config';

/**
 * Manual payment verification. Exports BillingService so AdminController can
 * reuse the very same approve/reject logic behind SuperAdminGuard — there is
 * no second implementation of activation anywhere.
 */
@Module({
  imports: [AuthModule, OnboardingModule, EntitlementsModule],
  controllers: [BillingController],
  providers: [
    BillingService,
    {
      provide: MANUAL_PAYMENT_INSTRUCTIONS,
      useFactory: () => manualPaymentInstructionsFromEnv(loadEnv()),
    },
  ],
  exports: [BillingService],
})
export class BillingModule {}
