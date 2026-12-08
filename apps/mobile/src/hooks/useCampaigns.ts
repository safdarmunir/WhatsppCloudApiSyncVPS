import { useInfiniteQuery } from '@tanstack/react-query';
import type { CampaignStatus } from '@cloudvision/shared/campaigns';
import { campaignsApi } from '../api/endpoints';

const PAGE_SIZE = 20;

export function useCampaigns(status?: CampaignStatus) {
  return useInfiniteQuery({
    queryKey: ['campaigns', { status: status ?? 'ALL' }],
    queryFn: ({ pageParam }) => campaignsApi.listCampaigns({ status, page: pageParam, pageSize: PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => {
      const loaded = lastPage.page * lastPage.pageSize;
      return loaded < lastPage.total ? lastPage.page + 1 : undefined;
    },
  });
}
