import Link from 'next/link';
import { getCurrentSession, getPlans } from '@/lib/server-api';
import { PlanCard } from '@/components/plan-card';

const CTA_CLASS =
  'inline-flex h-9 w-full items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90';

export default async function PricingPage() {
  const [plans, session] = await Promise.all([getPlans(), getCurrentSession()]);
  const ctaHref = session ? '/plans' : '/signup';

  return (
    <div className="mx-auto max-w-5xl px-4 py-16">
      <div className="mb-10 text-center">
        <h1 className="text-3xl font-semibold">Simple, transparent pricing</h1>
        <p className="mt-2 text-muted-foreground">
          No payment details required to apply. Every application is reviewed before access is
          granted.
        </p>
      </div>

      {plans.length === 0 ? (
        <p className="text-center text-muted-foreground">Plans are not available right now.</p>
      ) : (
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
          {plans.map((plan, index) => (
            <PlanCard
              key={plan.id}
              plan={plan}
              highlighted={index === 1}
              footer={
                <Link href={ctaHref} className={CTA_CLASS}>
                  Get started
                </Link>
              }
            />
          ))}
        </div>
      )}

      {!session ? (
        <p className="mt-10 text-center text-sm text-muted-foreground">
          Already have an account?{' '}
          <Link href="/login" className="font-medium text-foreground underline underline-offset-4">
            Sign in
          </Link>
        </p>
      ) : null}
    </div>
  );
}
