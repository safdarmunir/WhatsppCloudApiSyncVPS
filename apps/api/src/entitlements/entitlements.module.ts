import { Module } from '@nestjs/common';
import { ContactQuotaService } from './contact-quota.service';
import { OutboundMessageQuotaService } from './outbound-message-quota.service';

/**
 * Plan-limit enforcement shared across feature modules. Each service here is
 * the one implementation of its limit — Contacts, Inbox, Templates and
 * Campaigns import them rather than counting anything themselves.
 */
@Module({
  providers: [ContactQuotaService, OutboundMessageQuotaService],
  exports: [ContactQuotaService, OutboundMessageQuotaService],
})
export class EntitlementsModule {}
