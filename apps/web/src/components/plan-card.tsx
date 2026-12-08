import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import type { Currency, PlanSummary } from '@cloudvision/shared';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';

/** Currency-aware — each plan carries its own currency (see packages/shared/src/billing.ts), never assumed to be USD. */
function formatPrice(price: string, currency: Currency): string {
  const value = Number(price);
  if (!Number.isFinite(value)) return price;
  if (currency === 'PKR') {
    return `Rs. ${value.toLocaleString('en-US')}`;
  }
  return `$${value.toFixed(0)}`;
}

/** Every limit in the feature list is comma-grouped the same way, whatever its magnitude. */
function formatLimit(value: number): string {
  return value.toLocaleString('en-US');
}

function plural(value: number, singular: string): string {
  return `${formatLimit(value)} ${singular}${value === 1 ? '' : 's'}`;
}

export function PlanCard({
  plan,
  highlighted = false,
  badgeLabel = 'Popular',
  footer,
}: {
  plan: PlanSummary;
  highlighted?: boolean;
  /** Label shown in the highlighted badge — e.g. "Most Popular" on the onboarding page. */
  badgeLabel?: string;
  footer: ReactNode;
}) {
  const monthlyPrice = formatPrice(plan.monthlyPrice, plan.currency);
  const yearlyPrice = formatPrice(plan.yearlyPrice, plan.currency);

  // Every value is rendered from the backing Plan record — nothing about a
  // plan's limits is hardcoded in the frontend.
  const features = [
    plural(plan.teamMemberLimit, 'team member'),
    plural(plan.whatsappNumberLimit, 'WhatsApp number'),
    `${formatLimit(plan.contactLimit)} contacts`,
    `${formatLimit(plan.monthlyOutboundMessageLimit)} outbound messages/mo`,
    `${formatLimit(plan.campaignLimit)} campaigns`,
    `${formatLimit(plan.automationLimit)} automations`,
    ...(plan.aiAgentEnabled ? ['AI Agent with knowledge base'] : []),
  ];

  return (
    // Cards stretch to the row height, and the description below is the only
    // flexible region — so the price, the feature list and the CTA all land on
    // the same baseline in every card no matter how long a description is.
    // Highlighting is border/background only: the popular plan is never larger.
    <Card
      className={`flex h-full flex-col ${
        highlighted ? 'border-primary/60 bg-primary/5 shadow-md' : ''
      }`}
    >
      <CardHeader className="gap-0 pb-0">
        <div className="flex min-h-6 items-center justify-between gap-3">
          <CardTitle className="text-lg tracking-tight">{plan.name}</CardTitle>
          {highlighted ? (
            <Badge variant="primary" className="shrink-0">
              {badgeLabel}
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col pt-3">
        <CardDescription className="flex-1 leading-relaxed">{plan.description}</CardDescription>

        <div className="mt-5 border-t border-border/70 pt-5">
          <p className="text-3xl font-semibold tracking-tight text-foreground">{monthlyPrice}</p>
          <p className="mt-1 text-sm text-muted-foreground">per month</p>
          <p className="mt-0.5 text-xs text-muted-foreground">or {yearlyPrice} / year</p>
        </div>

        <ul className="mt-6 space-y-2.5 text-sm text-muted-foreground">
          {features.map((feature) => (
            <li key={feature} className="flex items-start gap-2.5">
              <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
              <span>{feature}</span>
            </li>
          ))}
        </ul>

        <div className="mt-7">{footer}</div>
      </CardContent>
    </Card>
  );
}
