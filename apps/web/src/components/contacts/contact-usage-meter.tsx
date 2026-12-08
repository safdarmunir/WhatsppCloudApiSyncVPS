import type { ContactUsageSummary } from '@cloudvision/shared';

/**
 * Type-only import above, deliberately: this is a client component, and a
 * *value* import from the @cloudvision/shared barrel pulls its Node-only
 * modules (password.ts -> node:crypto) into the browser bundle and fails
 * the Next build. Every other client component in this app follows the same
 * rule; runtime imports from shared only appear in server components.
 */

/** The share of the plan's contact allowance at which this starts warning. */
const WARNING_RATIO = 0.8;

const count = (value: number) => value.toLocaleString('en-US');

/**
 * Where the workspace stands against `Plan.contactLimit`.
 *
 * Two facts from the backend shape this (see ContactQuotaService):
 *  - a workspace with no subscription row is unlimited, so `limit` is null
 *    and there is no bar or warning to draw;
 *  - `used` can exceed `limit`, because an inbound customer message always
 *    creates its contact. So the ratio is clamped for the bar, `remaining`
 *    is already floored at 0 by the API, and "5,230 of 5,000" is a state
 *    this renders on purpose rather than a bug to hide.
 */
export function ContactUsageMeter({ usage }: { usage: ContactUsageSummary }) {
  const { used, limit, remaining } = usage;

  if (limit === null) {
    return (
      <p className="text-sm text-muted-foreground">
        {count(used)} {used === 1 ? 'contact' : 'contacts'}
      </p>
    );
  }

  const ratio = limit > 0 ? used / limit : 1;
  const atLimit = used >= limit;
  const warning = !atLimit && ratio >= WARNING_RATIO;

  const barWidth = `${Math.min(100, Math.max(0, ratio * 100))}%`;
  const barColor = atLimit ? 'bg-destructive' : warning ? 'bg-amber-500' : 'bg-primary';
  const valueColor = atLimit ? 'text-destructive' : warning ? 'text-amber-600' : 'text-foreground';

  return (
    <div className="space-y-1.5">
      <p className="text-sm text-muted-foreground">
        <span className={`font-medium tabular-nums ${valueColor}`}>
          {count(used)} of {count(limit)}
        </span>{' '}
        contacts used
        <span className="text-muted-foreground"> · {count(remaining ?? 0)} remaining</span>
      </p>
      <div
        className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={used}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-label={`${count(used)} of ${count(limit)} contacts used`}
      >
        <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: barWidth }} />
      </div>
      {atLimit ? (
        <p className="text-xs font-medium text-destructive">
          Contact limit reached. Upgrade your plan to add new contacts.
        </p>
      ) : null}
      {warning ? (
        <p className="text-xs text-amber-600">
          You are close to your plan&rsquo;s contact limit.
        </p>
      ) : null}
    </div>
  );
}
