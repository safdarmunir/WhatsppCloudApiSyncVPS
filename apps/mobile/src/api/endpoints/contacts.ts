import type { ContactListResult } from '@cloudvision/shared/messaging';
import { apiRequest } from '../client';

export interface ListContactsParams {
  search?: string;
  groupId?: string;
  page?: number;
  pageSize?: number;
}

export function listContacts(params: ListContactsParams = {}): Promise<ContactListResult> {
  return apiRequest<ContactListResult>('/contacts', {
    query: {
      search: params.search || undefined,
      groupId: params.groupId,
      page: params.page,
      pageSize: params.pageSize,
    },
  });
}
