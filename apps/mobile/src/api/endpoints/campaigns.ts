import type {
  CampaignChannel,
  CampaignDetail,
  CampaignListResult,
  CampaignRecipientStatus,
  CampaignReport,
  CampaignStatus,
} from '@cloudvision/shared/campaigns';
import { apiRequest } from '../client';

export interface ListCampaignsParams {
  channel?: CampaignChannel;
  status?: CampaignStatus;
  page?: number;
  pageSize?: number;
}

export function listCampaigns(params: ListCampaignsParams = {}): Promise<CampaignListResult> {
  return apiRequest<CampaignListResult>('/campaigns', {
    query: {
      channel: params.channel,
      status: params.status,
      page: params.page,
      pageSize: params.pageSize,
    },
  });
}

export function getCampaign(campaignId: string): Promise<{ campaign: CampaignDetail }> {
  return apiRequest<{ campaign: CampaignDetail }>(`/campaigns/${campaignId}`);
}

export interface GetCampaignReportParams {
  status?: CampaignRecipientStatus;
  page?: number;
  pageSize?: number;
}

/**
 * Read-only report view — Phase 1 mobile campaign detail deliberately has no
 * pause/resume/cancel/retry/send/duplicate controls (those stay web-only;
 * see WebPortalButton usages on the campaign detail screen).
 */
export function getCampaignReport(
  campaignId: string,
  params: GetCampaignReportParams = {},
): Promise<{ report: CampaignReport }> {
  return apiRequest<{ report: CampaignReport }>(`/campaigns/${campaignId}/report`, {
    query: { status: params.status, page: params.page, pageSize: params.pageSize },
  });
}
