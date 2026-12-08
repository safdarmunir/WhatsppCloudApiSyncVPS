import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { templatesApi } from '../api/endpoints';

export function useTemplates() {
  return useQuery({
    queryKey: ['templates'],
    queryFn: () => templatesApi.listTemplates(),
    select: (data) => data.templates,
  });
}

/** Pull-to-refresh on the templates screen re-syncs a template's status from Meta rather than just re-reading our own DB. */
export function useRefreshTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (templateId: string) => templatesApi.refreshTemplate(templateId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['templates'] }),
  });
}
