import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { campaignsApi } from '../api/endpoints';

const RECIPIENTS_PAGE_SIZE = 50;

export function useCampaignDetail(campaignId: string) {
  return useQuery({
    queryKey: ['campaigns', campaignId],
    queryFn: () => campaignsApi.getCampaign(campaignId),
    select: (data) => data.campaign,
    enabled: Boolean(campaignId),
  });
}

/** Recipient rows are real page-based pagination (report.recipients.{items,total,page,pageSize}). */
export function useCampaignReport(campaignId: string) {
  return useInfiniteQuery({
    queryKey: ['campaigns', campaignId, 'report'],
    queryFn: ({ pageParam }) =>
      campaignsApi.getCampaignReport(campaignId, { page: pageParam, pageSize: RECIPIENTS_PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => {
      const { recipients } = lastPage.report;
      const loaded = recipients.page * recipients.pageSize;
      return loaded < recipients.total ? recipients.page + 1 : undefined;
    },
    enabled: Boolean(campaignId),
  });
}
