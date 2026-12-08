import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { ContactsModule } from '../contacts/contacts.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { OutboundWebhooksModule } from '../outbound-webhooks/outbound-webhooks.module';
import { CampaignAudienceService } from './campaign-audience.service';
import { CampaignSettingsController } from './campaign-settings.controller';
import { CampaignSettingsService } from './campaign-settings.service';
import { CampaignQueueService } from './campaign-queue.service';
import { CampaignTickScheduler } from './campaign-tick-scheduler.service';
import { CampaignDispatchService } from './campaign-dispatch.service';
import { CampaignRecoveryService } from './campaign-recovery.service';
import { CampaignsController } from './campaigns.controller';
import { CampaignsService } from './campaigns.service';
import { CampaignsInternalController } from './campaigns-internal.controller';

/**
 * Email campaigns were removed (WhatsApp-only platform) — the former
 * EmailSendersController/Service and EmailTrackingController/Service are
 * deleted, not just unregistered. See CampaignsService/CampaignDispatchService
 * for the corresponding channel guards on the remaining shared code paths.
 */
@Module({
  imports: [AuthModule, WhatsAppModule, ContactsModule, WebhooksModule, OutboundWebhooksModule, EntitlementsModule],
  // CampaignSettingsController is registered before CampaignsController so
  // its static routes (/campaigns/settings/*) resolve before
  // CampaignsController's dynamic GET/PATCH /campaigns/:id would otherwise
  // try to interpret "settings" as a campaign id.
  controllers: [CampaignSettingsController, CampaignsController, CampaignsInternalController],
  providers: [
    CampaignAudienceService,
    CampaignSettingsService,
    CampaignQueueService,
    CampaignTickScheduler,
    CampaignDispatchService,
    CampaignRecoveryService,
    CampaignsService,
  ],
  exports: [CampaignDispatchService, CampaignRecoveryService, CampaignQueueService],
})
export class CampaignsModule {}
