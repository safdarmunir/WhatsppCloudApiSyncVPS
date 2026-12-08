import type { TemplateSummary } from '@cloudvision/shared/messaging';
import { apiRequest } from '../client';

export function listTemplates(): Promise<{ templates: TemplateSummary[] }> {
  return apiRequest<{ templates: TemplateSummary[] }>('/templates');
}

export function getTemplate(templateId: string): Promise<{ template: TemplateSummary }> {
  return apiRequest<{ template: TemplateSummary }>(`/templates/${templateId}`);
}

/**
 * Pull-to-refresh only — re-syncs this template's status from Meta. Create
 * / submit / duplicate / delete / sync-all stay web-only per Phase 1 scope.
 */
export function refreshTemplate(templateId: string): Promise<{ template: TemplateSummary }> {
  return apiRequest<{ template: TemplateSummary }>(`/templates/${templateId}/refresh`, { method: 'POST' });
}
