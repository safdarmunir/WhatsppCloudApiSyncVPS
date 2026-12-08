import { redirect } from 'next/navigation';
import { getCurrentSession, getPlans } from '@/lib/server-api';
import { PlanSelectGrid } from './plan-select-grid';

export default async function PlanSelectionPage() {
  const session = await getCurrentSession();
  if (!session) {
    redirect('/login');
  }

  const plans = await getPlans();

  return (
    <div className="mx-auto max-w-5xl px-4 py-16">
      <div className="mb-10 text-center">
        <h1 className="text-3xl font-semibold">Choose your plan</h1>
        <p className="mt-2 text-muted-foreground">
          Select a plan to submit your application. A member of our team reviews every application
          before granting access.
        </p>
      </div>
      <PlanSelectGrid plans={plans} />
    </div>
  );
}
