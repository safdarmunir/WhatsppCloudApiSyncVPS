import { redirect } from 'next/navigation';
import { hasPermission, PERMISSIONS } from '@cloudvision/shared';
import { getCurrentSession, requireApproved } from '@/lib/server-api';
import { NewAutomationClient } from '@/components/automations/new-automation-client';

export default async function NewAutomationPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;
  // The API enforces this too; redirecting keeps a member without the
  // permission out of a form they could never submit.
  if (!tenant || !hasPermission(tenant.role, PERMISSIONS.AUTOMATIONS_MANAGE)) {
    redirect('/automations');
  }
  return <NewAutomationClient />;
}
