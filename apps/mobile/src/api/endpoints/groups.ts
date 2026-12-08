import type { CampaignEligibility, GroupSummary } from '@cloudvision/shared/groups';
import { apiRequest } from '../client';

export function listGroups(): Promise<{ groups: GroupSummary[] }> {
  return apiRequest<{ groups: GroupSummary[] }>('/groups');
}

export function getCampaignEligibility(groupId: string): Promise<{ eligibility: CampaignEligibility }> {
  return apiRequest<{ eligibility: CampaignEligibility }>(`/groups/${groupId}/campaign-eligibility`);
}
