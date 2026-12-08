import { Module } from '@nestjs/common';
import { OutboundWebhooksModule } from '../outbound-webhooks/outbound-webhooks.module';
import { AutomationsModule } from '../automations/automations.module';
import { AiModule } from '../ai/ai.module';
import { WebhookQueueService } from './webhook-queue.service';
import { MetaWebhookAbuseGate } from './meta-webhook-ingress';
import { WebhooksController } from './webhooks.controller';
import { WebhooksInternalController } from './webhooks-internal.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [OutboundWebhooksModule, AutomationsModule, AiModule],
  controllers: [WebhooksController, WebhooksInternalController],
  providers: [WebhooksService, WebhookQueueService, MetaWebhookAbuseGate],
  // Exported so CampaignsInternalController can drive the recovery sweep from
  // the same worker-authenticated maintenance endpoint family, and so
  // OpsService can requeue events and report queue depth, without either
  // opening a second Redis connection.
  exports: [WebhooksService, WebhookQueueService],
})
export class WebhooksModule {}
