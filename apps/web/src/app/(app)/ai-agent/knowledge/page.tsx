import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS } from '@cloudvision/shared';
import type { KnowledgeSourceView } from '@cloudvision/shared/ai-agent';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { AiKnowledgeClient } from '@/components/ai/ai-knowledge-client';

export default async function AiKnowledgePage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see its knowledge base."
      />
    );
  }

  const res = await serverApiFetch('/ai-agent/knowledge');
  const sources: KnowledgeSourceView[] = res.ok ? ((await res.json()) as { sources: KnowledgeSourceView[] }).sources : [];

  return <AiKnowledgeClient initial={sources} canManage={hasPermission(tenant.role, PERMISSIONS.AI_AGENT_MANAGE)} />;
}
