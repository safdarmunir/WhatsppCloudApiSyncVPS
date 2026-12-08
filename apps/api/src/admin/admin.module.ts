import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { PlansModule } from '../plans/plans.module';
import { CampaignsModule } from '../campaigns/campaigns.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { OutboundWebhooksModule } from '../outbound-webhooks/outbound-webhooks.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';

@Module({
  // CampaignsModule exports CampaignQueueService (queue introspection) and
  // WebhooksModule exports WebhooksService (replay) — OpsService reuses both
  // rather than opening its own Redis connection or duplicating replay logic.
  imports: [
    OnboardingModule,
    PlansModule,
    CampaignsModule,
    WebhooksModule,
    OutboundWebhooksModule,
    BillingModule,
    EntitlementsModule,
  ],
  controllers: [AdminController, OpsController],
  providers: [AdminService, OpsService],
})
export class AdminModule {}
