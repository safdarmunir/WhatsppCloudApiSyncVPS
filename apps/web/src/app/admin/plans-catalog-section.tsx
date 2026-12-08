import type { PlanSummary } from '@cloudvision/shared';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';

/**
 * Read-only catalog of the active plans, rendered from whatever the plans
 * API returns — nothing here is hardcoded. Rendered inside /admin, which is
 * already guarded by the Super Admin layout.
 */
function formatPrice(amount: string, currency: string): string {
  const value = Number(amount);
  if (!Number.isFinite(value)) return `${currency} ${amount}`;
  return `${currency} ${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

function formatLimit(value: number): string {
  return value.toLocaleString('en-US');
}

function FeatureBadge({ label, enabled }: { label: string; enabled: boolean }) {
  return <Badge variant={enabled ? 'success' : 'neutral'}>{enabled ? label : `No ${label}`}</Badge>;
}

export function PlansCatalogSection({ plans }: { plans: PlanSummary[] }) {
  const ordered = [...plans].sort((a, b) => a.sortOrder - b.sortOrder);

  return (
    <section className="space-y-3" aria-labelledby="admin-plans-heading">
      <div>
        <h2 id="admin-plans-heading" className="text-lg font-semibold tracking-tight">
          Plans
        </h2>
        <p className="text-sm text-muted-foreground">Active subscription plans (read-only).</p>
      </div>

      {ordered.length === 0 ? (
        <Card>
          <CardContent className="p-6 text-center text-sm text-muted-foreground">
            No active plans found. Plans are created with the plan seed command and appear here once they exist.
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {ordered.map((plan) => (
            <Card key={plan.id}>
              <CardHeader>
                <CardTitle>{plan.name}</CardTitle>
                <CardDescription>
                  <code className="text-xs">{plan.code}</code>
                  {plan.description ? ` — ${plan.description}` : ''}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                <div>
                  <p className="text-xl font-semibold">
                    {formatPrice(plan.monthlyPrice, plan.currency)}
                    <span className="text-sm font-normal text-muted-foreground"> / month</span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatPrice(plan.yearlyPrice, plan.currency)} / year
                  </p>
                </div>
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                  <dt className="text-muted-foreground">Team members</dt>
                  <dd className="text-right">{formatLimit(plan.teamMemberLimit)}</dd>
                  <dt className="text-muted-foreground">WhatsApp numbers</dt>
                  <dd className="text-right">{formatLimit(plan.whatsappNumberLimit)}</dd>
                  <dt className="text-muted-foreground">Contacts</dt>
                  <dd className="text-right">{formatLimit(plan.contactLimit)}</dd>
                  <dt className="text-muted-foreground">Outbound messages / mo</dt>
                  <dd className="text-right">{formatLimit(plan.monthlyOutboundMessageLimit)}</dd>
                  <dt className="text-muted-foreground">Campaigns</dt>
                  <dd className="text-right">{formatLimit(plan.campaignLimit)}</dd>
                  <dt className="text-muted-foreground">Automations</dt>
                  <dd className="text-right">{formatLimit(plan.automationLimit)}</dd>
                  <dt className="text-muted-foreground">Recipients / campaign</dt>
                  <dd className="text-right">{formatLimit(plan.maxRecipientsPerCampaign)}</dd>
                  <dt className="text-muted-foreground">WhatsApp campaign sends / mo</dt>
                  <dd className="text-right">{formatLimit(plan.monthlyWhatsappCampaignSends)}</dd>
                  <dt className="text-muted-foreground">API requests / mo</dt>
                  <dd className="text-right">{plan.apiAccessEnabled ? formatLimit(plan.monthlyApiRequestLimit) : '—'}</dd>
                  <dt className="text-muted-foreground">Webhook subscriptions</dt>
                  <dd className="text-right">{plan.webhooksEnabled ? formatLimit(plan.webhookSubscriptionLimit) : '—'}</dd>
                </dl>
                <div className="flex flex-wrap gap-1.5">
                  <FeatureBadge label="AI Agent" enabled={plan.aiAgentEnabled} />
                  <FeatureBadge label="API access" enabled={plan.apiAccessEnabled} />
                  <FeatureBadge label="Webhooks" enabled={plan.webhooksEnabled} />
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
