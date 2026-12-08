import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { OutboundWebhooksModule } from '../outbound-webhooks/outbound-webhooks.module';
import { AuditModule } from '../audit/audit.module';
import { InboxController } from './inbox.controller';
import { InboxService } from './inbox.service';
import { TeamInboxController } from './team-inbox.controller';
import { TeamInboxService } from './team-inbox.service';

@Module({
  imports: [AuthModule, WhatsAppModule, OutboundWebhooksModule, EntitlementsModule, AuditModule],
  controllers: [InboxController, TeamInboxController],
  providers: [InboxService, TeamInboxService],
  exports: [InboxService, TeamInboxService],
})
export class InboxModule {}
