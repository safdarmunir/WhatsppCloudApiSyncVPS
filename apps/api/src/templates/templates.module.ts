import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { OutboundWebhooksModule } from '../outbound-webhooks/outbound-webhooks.module';
import { TemplatesController } from './templates.controller';
import { TemplatesService } from './templates.service';

@Module({
  imports: [AuthModule, WhatsAppModule, OutboundWebhooksModule, EntitlementsModule],
  controllers: [TemplatesController],
  providers: [TemplatesService],
  exports: [TemplatesService],
})
export class TemplatesModule {}
