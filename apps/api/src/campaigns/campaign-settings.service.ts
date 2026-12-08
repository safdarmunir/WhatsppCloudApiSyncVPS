import { Injectable } from '@nestjs/common';
import type { CampaignSettings } from '@cloudvision/database';
import type { CampaignSettingsSummary, UpdateCampaignSettingsInput } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';

const DEFAULTS: CampaignSettingsSummary = {
  defaultConnectionId: null,
  defaultTestPhoneNumber: null,
  defaultWhatsappSendRatePerMinute: 60,
  retryFailedMessages: false,
  maxRetryAttempts: 3,
  maxRecipientsPerCampaign: null,
  dailySendLimit: null,
  monthlySendLimit: null,
  defaultGroupId: null,
  defaultScheduleTimezone: 'UTC',
  defaultCampaignNamingFormat: null,
  updatedAt: null,
};

/** Singleton settings row per workspace — upsert pattern, same as OnboardingProgress. */
@Injectable()
export class CampaignSettingsService {
  public constructor(private readonly prisma: PrismaService) {}

  public async get(organizationId: string, companyId: string): Promise<CampaignSettingsSummary> {
    const row = await this.prisma.campaignSettings.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    // No row yet -> nothing has ever been saved; return defaults without
    // writing anything (a page view should never create a database row).
    return row ? this.toSummary(row) : DEFAULTS;
  }

  public async update(
    organizationId: string,
    companyId: string,
    updatedByUserId: string,
    input: UpdateCampaignSettingsInput,
  ): Promise<CampaignSettingsSummary> {
    const data = {
      ...(input.defaultConnectionId !== undefined && { defaultConnectionId: input.defaultConnectionId }),
      ...(input.defaultTestPhoneNumber !== undefined && { defaultTestPhoneNumber: input.defaultTestPhoneNumber }),
      ...(input.defaultWhatsappSendRatePerMinute !== undefined && {
        defaultWhatsappSendRatePerMinute: input.defaultWhatsappSendRatePerMinute,
      }),
      ...(input.retryFailedMessages !== undefined && { retryFailedMessages: input.retryFailedMessages }),
      ...(input.maxRetryAttempts !== undefined && { maxRetryAttempts: input.maxRetryAttempts }),
      ...(input.maxRecipientsPerCampaign !== undefined && {
        maxRecipientsPerCampaign: input.maxRecipientsPerCampaign,
      }),
      ...(input.dailySendLimit !== undefined && { dailySendLimit: input.dailySendLimit }),
      ...(input.monthlySendLimit !== undefined && { monthlySendLimit: input.monthlySendLimit }),
      ...(input.defaultGroupId !== undefined && { defaultGroupId: input.defaultGroupId }),
      ...(input.defaultScheduleTimezone !== undefined && {
        defaultScheduleTimezone: input.defaultScheduleTimezone,
      }),
      ...(input.defaultCampaignNamingFormat !== undefined && {
        defaultCampaignNamingFormat: input.defaultCampaignNamingFormat,
      }),
      updatedByUserId,
    };

    const row = await this.prisma.campaignSettings.upsert({
      where: { organizationId_companyId: { organizationId, companyId } },
      update: data,
      create: { organizationId, companyId, ...data },
    });

    return this.toSummary(row);
  }

  private toSummary(row: CampaignSettings): CampaignSettingsSummary {
    return {
      defaultConnectionId: row.defaultConnectionId,
      defaultTestPhoneNumber: row.defaultTestPhoneNumber,
      defaultWhatsappSendRatePerMinute: row.defaultWhatsappSendRatePerMinute,
      retryFailedMessages: row.retryFailedMessages,
      maxRetryAttempts: row.maxRetryAttempts,
      maxRecipientsPerCampaign: row.maxRecipientsPerCampaign,
      dailySendLimit: row.dailySendLimit,
      monthlySendLimit: row.monthlySendLimit,
      defaultGroupId: row.defaultGroupId,
      defaultScheduleTimezone: row.defaultScheduleTimezone,
      defaultCampaignNamingFormat: row.defaultCampaignNamingFormat,
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
