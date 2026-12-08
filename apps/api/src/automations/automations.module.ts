import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AiModule } from '../ai/ai.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { InboxModule } from '../inbox/inbox.module';
import { TemplatesModule } from '../templates/templates.module';
import { OutboundWebhooksModule } from '../outbound-webhooks/outbound-webhooks.module';
import { AutomationEngineService } from './automation-engine.service';
import { AutomationQueueService } from './automation-queue.service';
import { AutomationTriggerService } from './automation-trigger.service';
import { AutomationsController } from './automations.controller';
import { AutomationsInternalController } from './automations-internal.controller';
import { AutomationsService } from './automations.service';

/**
 * Automations (Flow Builder).
 *
 * Sending is delegated to InboxModule/TemplatesModule rather than
 * reimplemented, and webhook nodes reuse OutboundWebhooksModule's SSRF
 * destination policy — so an automation is bound by exactly the same
 * connection, 24-hour window, contact quota, monthly outbound quota and
 * destination rules as every other send path.
 *
 * WebhooksModule imports this module (for AutomationTriggerService) and this
 * module imports none of it, so the module graph stays acyclic.
 */
@Module({
  imports: [AuthModule, InboxModule, TemplatesModule, OutboundWebhooksModule, EntitlementsModule, AiModule],
  controllers: [AutomationsController, AutomationsInternalController],
  providers: [AutomationQueueService, AutomationEngineService, AutomationTriggerService, AutomationsService],
  exports: [AutomationTriggerService, AutomationQueueService, AutomationEngineService, AutomationsService],
})
export class AutomationsModule {}
