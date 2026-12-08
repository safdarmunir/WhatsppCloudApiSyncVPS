import { Module } from '@nestjs/common';
import { PrismaModule } from './prisma/prisma.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { WhatsAppModule } from './whatsapp/whatsapp.module';
import { TeamModule } from './team/team.module';
import { HealthModule } from './health/health.module';
import { TemplatesModule } from './templates/templates.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { InboxModule } from './inbox/inbox.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { ContactsModule } from './contacts/contacts.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { PlansModule } from './plans/plans.module';
import { AdminModule } from './admin/admin.module';
import { CampaignsModule } from './campaigns/campaigns.module';
import { DevicesModule } from './devices/devices.module';
import { OutboundWebhooksModule } from './outbound-webhooks/outbound-webhooks.module';
import { BillingModule } from './billing/billing.module';
import { PublicApiModule } from './public-api/public-api.module';
import { AutomationsModule } from './automations/automations.module';
import { AiModule } from './ai/ai.module';

@Module({
  imports: [
    PrismaModule,
    AuditModule,
    AuthModule,
    WorkspacesModule,
    WhatsAppModule,
    TeamModule,
    HealthModule,
    TemplatesModule,
    WebhooksModule,
    InboxModule,
    AnalyticsModule,
    ContactsModule,
    OnboardingModule,
    PlansModule,
    AdminModule,
    CampaignsModule,
    DevicesModule,
    OutboundWebhooksModule,
    PublicApiModule,
    BillingModule,
    AutomationsModule,
    AiModule,
  ],
})
export class AppModule {}
