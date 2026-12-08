import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS } from '@cloudvision/shared';
import type { AiAgentOverview } from '@cloudvision/shared/ai-agent';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { AiAgentClient } from '@/components/ai/ai-agent-client';

const EMPTY_OVERVIEW: AiAgentOverview = {
  agent: null,
  provider: {
    provider: null,
    model: null,
    status: 'NOT_CONFIGURED',
    apiKeyMaskedHint: null,
    lastVerifiedAt: null,
    lastErrorCode: null,
    configured: false,
  },
  entitled: false,
  providerConfigured: false,
  usage: {
    today: { requests: 0, succeeded: 0, failed: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, averageLatencyMs: null },
    month: { requests: 0, succeeded: 0, failed: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, averageLatencyMs: null },
  },
};

export default async function AiAgentPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to set up its AI Agent."
      />
    );
  }

  const res = await serverApiFetch('/ai-agent');
  const initial: AiAgentOverview = res.ok ? ((await res.json()) as AiAgentOverview) : EMPTY_OVERVIEW;

  return <AiAgentClient initial={initial} canManage={hasPermission(tenant.role, PERMISSIONS.AI_AGENT_MANAGE)} />;
}
