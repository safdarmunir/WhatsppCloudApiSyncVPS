import { notFound } from 'next/navigation';
import {
  hasPermission,
  PERMISSIONS,
  type AutomationDetail,
  type AutomationRunListResult,
  type TemplateSummary,
} from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { AutomationDetailClient } from '@/components/automations/automation-detail-client';

export default async function AutomationDetailPage({
  params,
}: {
  params: Promise<{ automationId: string }>;
}) {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;
  const { automationId } = await params;
  if (!tenant) notFound();

  const res = await serverApiFetch(`/automations/${automationId}`);
  if (!res.ok) notFound();
  const { automation } = (await res.json()) as { automation: AutomationDetail };

  const [runsRes, templatesRes] = await Promise.all([
    serverApiFetch(`/automations/${automationId}/runs`),
    serverApiFetch('/templates'),
  ]);
  const runs: AutomationRunListResult = runsRes.ok
    ? ((await runsRes.json()) as AutomationRunListResult)
    : { runs: [], total: 0, page: 1, pageSize: 20 };
  const templates = templatesRes.ok
    ? (((await templatesRes.json()) as { templates: TemplateSummary[] }).templates ?? []).map((template) => ({
        id: template.id,
        name: template.name,
        language: template.language,
        status: template.status,
      }))
    : [];

  return (
    <AutomationDetailClient
      initial={automation}
      initialRuns={runs}
      templates={templates}
      canManage={hasPermission(tenant.role, PERMISSIONS.AUTOMATIONS_MANAGE)}
    />
  );
}
