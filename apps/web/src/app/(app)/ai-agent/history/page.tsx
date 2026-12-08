import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import type { AiGenerationView } from '@cloudvision/shared/ai-agent';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { AiHistoryClient } from '@/components/ai/ai-history-client';

interface HistoryResult {
  generations: AiGenerationView[];
  total: number;
  page: number;
  pageSize: number;
}

export default async function AiHistoryPage() {
  await requireApproved();
  const session = await getCurrentSession();

  if (!session?.tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see its AI history."
      />
    );
  }

  const res = await serverApiFetch('/ai-agent/generations');
  const initial: HistoryResult = res.ok
    ? ((await res.json()) as HistoryResult)
    : { generations: [], total: 0, page: 1, pageSize: 20 };

  return <AiHistoryClient initial={initial} />;
}
