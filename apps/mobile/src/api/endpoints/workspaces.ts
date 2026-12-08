import type { TenantContext, WorkspaceSummary } from '@cloudvision/shared/tenant';
import { apiRequest } from '../client';

export function listWorkspaces(): Promise<WorkspaceSummary[]> {
  return apiRequest<WorkspaceSummary[]>('/workspaces');
}

/**
 * Persists the selection server-side on the session row — the mobile app
 * never sends organizationId/companyId on any other request afterward
 * (see src/auth/auth-context.tsx workspace isolation notes).
 */
export function selectWorkspace(organizationId: string, companyId: string): Promise<{ tenant: TenantContext }> {
  return apiRequest<{ tenant: TenantContext }>('/workspaces/select', {
    method: 'POST',
    body: { organizationId, companyId },
  });
}
