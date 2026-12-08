import type { OutboundMessageUsage } from '@cloudvision/shared';

/**
 * Type-only import above, deliberately: a *value* import from the
 * @cloudvision/shared barrel pulls its Node-only modules (password.ts ->
 * node:crypto) into the browser bundle and fails the Next build. Every
 * client-reachable component in this app follows the same rule.
 */

/** Mirrors OUTBOUND_MESSAGE_WARNING_RATIO in packages/shared. */
const WARNING_RATIO = 0.8;

const count = (value: number) => value.toLocaleString('en-US');

function formatResetDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * This month's outbound-message allowance.
 *
 * Two facts from the backend shape this (see OutboundMessageQuotaService):
 *  - a workspace with no subscription row is unlimited, so `limit` is null
 *    and there is no bar or warning to draw;
 *  - `used` counts admitted sends and can exceed `limit` after a plan
 *    downgrade, so the ratio is clamped for the bar and `remaining` (already
 *    floored at 0 by the API) is never rendered negative.
 */
export function OutboundUsageMeter({ usage }: { usage: OutboundMessageUsage }) {
  const { used, limit, remaining, resetAt, planLimit, additionalAllowance } = usage;
  const resets = formatResetDate(resetAt);

  if (limit === null) {
    return (
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">Outbound messages</p>
        <p className="text-sm text-muted-foreground">
          {count(used)} sent this month
          {resets ? ` · resets ${resets}` : ''}
        </p>
      </div>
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
      <p className="text-sm font-medium text-foreground">Outbound messages</p>
      <p className="text-sm text-muted-foreground">
        <span className={`font-medium tabular-nums ${valueColor}`}>
          {count(used)} / {count(limit)}
        </span>{' '}
        used this month
        <span className="text-muted-foreground"> · {count(remaining ?? 0)} remaining</span>
      </p>
      <div
        className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={used}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-label={`${count(used)} of ${count(limit)} outbound messages used this month`}
      >
        <div
          className={`h-full rounded-full transition-all ${barColor}`}
          style={{ width: barWidth }}
        />
      </div>
      {atLimit ? (
        <p className="text-xs font-medium text-destructive">
          Outbound message limit reached{resets ? ` — resets ${resets}` : ''}.
        </p>
      ) : null}
      {warning ? (
        <p className="text-xs text-amber-600">
          You are close to this month&rsquo;s outbound message limit
          {resets ? ` — resets ${resets}` : ''}.
        </p>
      ) : null}
      {additionalAllowance > 0 && planLimit !== null ? (
        // Breakdown only when there is something to explain. The admin's
        // internal reason for the grant is deliberately never sent here.
        <p className="text-xs text-muted-foreground">
          Plan allowance: {count(planLimit)} · Additional allowance: {count(additionalAllowance)}
        </p>
      ) : null}
      {!atLimit && !warning && resets ? (
        <p className="text-xs text-muted-foreground">Resets {resets}</p>
      ) : null}
    </div>
  );
}
