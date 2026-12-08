import { useQuery } from '@tanstack/react-query';
import { groupsApi } from '../api/endpoints';

export function useGroups() {
  return useQuery({
    queryKey: ['groups'],
    queryFn: () => groupsApi.listGroups(),
    select: (data) => data.groups,
  });
}
