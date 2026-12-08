import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { loadEnv } from '../env';
import { OutboundWebhookDeliveryService } from './outbound-webhook-delivery.service';
import { OutboundWebhookEventsService } from './outbound-webhook-events.service';
import { OutboundWebhookQueueService } from './outbound-webhook-queue.service';
import { OutboundWebhookSecretCipher } from './outbound-webhook-secret-cipher';
import { OutboundWebhookDeliveriesController, OutboundWebhooksController } from './outbound-webhooks.controller';
import { OutboundWebhooksInternalController } from './outbound-webhooks-internal.controller';
import { OutboundWebhooksService } from './outbound-webhooks.service';
import {
  OUTBOUND_WEBHOOK_DESTINATION_POLICY,
  systemHostLookup,
  type WebhookDestinationPolicy,
} from './webhook-destination';

/**
 * Outbound tenant webhooks. Depends on nothing but auth, Prisma and Redis, so
 * the modules that emit message events (webhooks, inbox, templates,
 * campaigns) can import it without a cycle.
 */
@Module({
  imports: [AuthModule],
  controllers: [OutboundWebhooksController, OutboundWebhookDeliveriesController, OutboundWebhooksInternalController],
  providers: [
    OutboundWebhookQueueService,
    OutboundWebhookSecretCipher,
    OutboundWebhookEventsService,
    OutboundWebhookDeliveryService,
    OutboundWebhooksService,
    {
      provide: OUTBOUND_WEBHOOK_DESTINATION_POLICY,
      useFactory: (): WebhookDestinationPolicy => ({
        allowPrivateNetworks: loadEnv().OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS,
        lookup: systemHostLookup,
      }),
    },
  ],
  exports: [
    OutboundWebhookEventsService,
    OutboundWebhookQueueService,
    OutboundWebhookDeliveryService,
    // Exported so AutomationsModule's webhook node resolves destinations
    // under exactly the same SSRF policy as tenant webhook deliveries.
    OUTBOUND_WEBHOOK_DESTINATION_POLICY,
  ],
})
export class OutboundWebhooksModule {}
