import { notFound } from 'next/navigation';
import { hasPermission, PERMISSIONS, type CampaignDetail } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { CampaignDetailClient } from '@/components/campaigns/campaign-detail-client';

export default async function CampaignDetailPage({
  params,
}: {
  params: Promise<{ campaignId: string }>;
}) {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;
  const { campaignId } = await params;

  if (!tenant) {
    notFound();
  }

  const res = await serverApiFetch(`/campaigns/${campaignId}`);
  if (!res.ok) {
    notFound();
  }
  const { campaign } = (await res.json()) as { campaign: CampaignDetail };
  const canManage = hasPermission(tenant.role, PERMISSIONS.CAMPAIGNS_MANAGE);

  return <CampaignDetailClient initial={campaign} canManage={canManage} />;
}
