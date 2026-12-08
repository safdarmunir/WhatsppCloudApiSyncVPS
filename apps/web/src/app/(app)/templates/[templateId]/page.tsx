import { notFound } from 'next/navigation';
import { hasPermission, PERMISSIONS, type TemplateSummary } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { TemplateDetailClient } from '@/components/templates/template-detail-client';

export default async function TemplateDetailPage({
  params,
}: {
  params: Promise<{ templateId: string }>;
}) {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;
  const { templateId } = await params;

  if (!tenant) {
    notFound();
  }

  const res = await serverApiFetch(`/templates/${templateId}`);
  if (!res.ok) {
    notFound();
  }
  const { template } = (await res.json()) as { template: TemplateSummary };
  const canManage = hasPermission(tenant.role, PERMISSIONS.TEMPLATES_MANAGE);

  return <TemplateDetailClient initial={template} canManage={canManage} />;
}
