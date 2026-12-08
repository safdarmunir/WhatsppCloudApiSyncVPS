/**
 * Repeatable, idempotent plan catalog seed. Safe to run any number of
 * times (upserts by `code`, never duplicates) — run it again after editing
 * the limits/prices below to push the change to an existing database.
 */
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { getPrismaClient, type Currency } from './client';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

interface PlanSeedRow {
  name: string;
  code: string;
  description: string;
  monthlyPrice: string;
  yearlyPrice: string;
  currency: Currency;
  teamMemberLimit: number;
  whatsappNumberLimit: number;
  contactLimit: number;
  monthlyOutboundMessageLimit: number;
  /// Max campaigns total for a workspace — see the Campaigns module build
  /// report (this field predates Campaigns but its name already fit).
  campaignLimit: number;
  automationLimit: number;
  maxRecipientsPerCampaign: number;
  monthlyWhatsappCampaignSends: number;
  monthlyEmailCampaignSends: number;
  maxEmailSenders: number;
  /// Public /v1 API (API keys) and its monthly request allowance (calendar month, UTC).
  apiAccessEnabled: boolean;
  /// AI Agent: knowledge base, auto-replies and human handover.
  aiAgentEnabled: boolean;
  monthlyApiRequestLimit: number;
  /// Outbound tenant webhooks and how many subscriptions a workspace may configure.
  webhooksEnabled: boolean;
  webhookSubscriptionLimit: number;
  sortOrder: number;
}

const PLANS: PlanSeedRow[] = [
  {
    name: 'Starter',
    code: 'starter',
    description: 'For small teams just getting started with WhatsApp business messaging.',
    monthlyPrice: '3000.00',
    yearlyPrice: '30000.00',
    currency: 'PKR',
    teamMemberLimit: 2,
    whatsappNumberLimit: 1,
    contactLimit: 5000,
    monthlyOutboundMessageLimit: 1000,
    campaignLimit: 0,
    automationLimit: 0,
    maxRecipientsPerCampaign: 0,
    monthlyWhatsappCampaignSends: 0,
    monthlyEmailCampaignSends: 0,
    maxEmailSenders: 0,
    apiAccessEnabled: false,
    aiAgentEnabled: false,
    monthlyApiRequestLimit: 0,
    webhooksEnabled: false,
    webhookSubscriptionLimit: 0,
    sortOrder: 0,
  },
  {
    name: 'Professional',
    code: 'professional',
    description: 'For growing teams that need more contacts, messages, and seats.',
    monthlyPrice: '7500.00',
    yearlyPrice: '75000.00',
    currency: 'PKR',
    teamMemberLimit: 5,
    whatsappNumberLimit: 2,
    contactLimit: 15000,
    monthlyOutboundMessageLimit: 5000,
    campaignLimit: 5,
    automationLimit: 5,
    maxRecipientsPerCampaign: 2000,
    monthlyWhatsappCampaignSends: 5,
    monthlyEmailCampaignSends: 5,
    maxEmailSenders: 1,
    apiAccessEnabled: true,
    aiAgentEnabled: true,
    monthlyApiRequestLimit: 10000,
    webhooksEnabled: true,
    webhookSubscriptionLimit: 2,
    sortOrder: 1,
  },
  {
    name: 'Business',
    code: 'business',
    description: 'For established businesses running multiple numbers and larger teams.',
    monthlyPrice: '15000.00',
    yearlyPrice: '150000.00',
    currency: 'PKR',
    teamMemberLimit: 15,
    whatsappNumberLimit: 5,
    contactLimit: 50000,
    monthlyOutboundMessageLimit: 20000,
    campaignLimit: 20,
    automationLimit: 20,
    maxRecipientsPerCampaign: 10000,
    monthlyWhatsappCampaignSends: 20,
    monthlyEmailCampaignSends: 20,
    maxEmailSenders: 3,
    apiAccessEnabled: true,
    aiAgentEnabled: true,
    monthlyApiRequestLimit: 100000,
    webhooksEnabled: true,
    webhookSubscriptionLimit: 10,
    sortOrder: 2,
  },
  {
    name: 'Enterprise',
    code: 'enterprise',
    description: 'For large organizations with high volume needs.',
    monthlyPrice: '249.00',
    yearlyPrice: '2490.00',
    currency: 'USD',
    teamMemberLimit: 50,
    whatsappNumberLimit: 20,
    contactLimit: 100000,
    monthlyOutboundMessageLimit: 200000,
    campaignLimit: 100,
    automationLimit: 100,
    maxRecipientsPerCampaign: 100000,
    monthlyWhatsappCampaignSends: 100,
    monthlyEmailCampaignSends: 100,
    maxEmailSenders: 10,
    apiAccessEnabled: true,
    aiAgentEnabled: true,
    monthlyApiRequestLimit: 1000000,
    webhooksEnabled: true,
    webhookSubscriptionLimit: 50,
    sortOrder: 3,
  },
];

export async function seedPlans(): Promise<{ codes: string[] }> {
  const prisma = getPrismaClient();

  for (const plan of PLANS) {
    await prisma.plan.upsert({
      where: { code: plan.code },
      update: {
        name: plan.name,
        description: plan.description,
        monthlyPrice: plan.monthlyPrice,
        yearlyPrice: plan.yearlyPrice,
        currency: plan.currency,
        teamMemberLimit: plan.teamMemberLimit,
        whatsappNumberLimit: plan.whatsappNumberLimit,
        contactLimit: plan.contactLimit,
        monthlyOutboundMessageLimit: plan.monthlyOutboundMessageLimit,
        campaignLimit: plan.campaignLimit,
        automationLimit: plan.automationLimit,
        maxRecipientsPerCampaign: plan.maxRecipientsPerCampaign,
        monthlyWhatsappCampaignSends: plan.monthlyWhatsappCampaignSends,
        monthlyEmailCampaignSends: plan.monthlyEmailCampaignSends,
        maxEmailSenders: plan.maxEmailSenders,
        apiAccessEnabled: plan.apiAccessEnabled,
        aiAgentEnabled: plan.aiAgentEnabled,
        monthlyApiRequestLimit: plan.monthlyApiRequestLimit,
        webhooksEnabled: plan.webhooksEnabled,
        webhookSubscriptionLimit: plan.webhookSubscriptionLimit,
        sortOrder: plan.sortOrder,
        isActive: true,
      },
      create: {
        name: plan.name,
        code: plan.code,
        description: plan.description,
        monthlyPrice: plan.monthlyPrice,
        yearlyPrice: plan.yearlyPrice,
        currency: plan.currency,
        teamMemberLimit: plan.teamMemberLimit,
        whatsappNumberLimit: plan.whatsappNumberLimit,
        contactLimit: plan.contactLimit,
        monthlyOutboundMessageLimit: plan.monthlyOutboundMessageLimit,
        campaignLimit: plan.campaignLimit,
        automationLimit: plan.automationLimit,
        maxRecipientsPerCampaign: plan.maxRecipientsPerCampaign,
        monthlyWhatsappCampaignSends: plan.monthlyWhatsappCampaignSends,
        monthlyEmailCampaignSends: plan.monthlyEmailCampaignSends,
        maxEmailSenders: plan.maxEmailSenders,
        apiAccessEnabled: plan.apiAccessEnabled,
        aiAgentEnabled: plan.aiAgentEnabled,
        monthlyApiRequestLimit: plan.monthlyApiRequestLimit,
        webhooksEnabled: plan.webhooksEnabled,
        webhookSubscriptionLimit: plan.webhookSubscriptionLimit,
        sortOrder: plan.sortOrder,
      },
    });
  }

  return { codes: PLANS.map((plan) => plan.code) };
}

if (require.main === module) {
  seedPlans()
    .then((result) => {
      // eslint-disable-next-line no-console
      console.log(`Plan seed complete: ${result.codes.join(', ')}`);
      return getPrismaClient().$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error('Plan seed failed:', error);
      await getPrismaClient().$disconnect();
      process.exit(1);
    });
}
