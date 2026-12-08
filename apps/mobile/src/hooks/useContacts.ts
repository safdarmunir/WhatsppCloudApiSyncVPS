import { useInfiniteQuery } from '@tanstack/react-query';
import { contactsApi } from '../api/endpoints';

const PAGE_SIZE = 20;

/** Real server-side page-based pagination (GET /contacts?page=&pageSize=&total=) — unlike Inbox, which has none. */
export function useContacts(search: string) {
  return useInfiniteQuery({
    queryKey: ['contacts', { search }],
    queryFn: ({ pageParam }) => contactsApi.listContacts({ search, page: pageParam, pageSize: PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => {
      const loaded = lastPage.page * lastPage.pageSize;
      return loaded < lastPage.total ? lastPage.page + 1 : undefined;
    },
  });
}
