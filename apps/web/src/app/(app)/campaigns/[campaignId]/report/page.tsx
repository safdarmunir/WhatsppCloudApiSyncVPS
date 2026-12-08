import { notFound } from 'next/navigation';
import { hasPermission, PERMISSIONS, type CampaignReport } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { CampaignReportClient } from '@/components/campaigns/campaign-report-client';

export default async function CampaignReportPage({
  params,
}: {
  params: Promise<{ campaignId: string }>;
}) {
  await requireApproved();
  const session = await getCurrentSession();
  const { campaignId } = await params;

  if (!session?.tenant) {
    notFound();
  }

  const res = await serverApiFetch(`/campaigns/${campaignId}/report?page=1&pageSize=50`);
  if (!res.ok) {
    notFound();
  }
  const { report } = (await res.json()) as { report: CampaignReport };
  const canManage = hasPermission(session.tenant.role, PERMISSIONS.CAMPAIGNS_MANAGE);

  return <CampaignReportClient campaignId={campaignId} initial={report} canManage={canManage} />;
}
