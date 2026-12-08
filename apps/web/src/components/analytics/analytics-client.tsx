'use client';

import * as React from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Download, RefreshCw } from 'lucide-react';
import { Button, cn } from '@cloudvision/ui';
import {
  ANALYTICS_RANGE_PRESETS,
  DEFAULT_ANALYTICS_RANGE,
  type AnalyticsExportReport,
  type AnalyticsRange,
} from '@cloudvision/shared/analytics';
import { RangePicker } from './primitives';
import { AiTab, AutomationsTab, CampaignsTab, InboxTab, MessagesTab, OverviewTab, type TabProps } from './analytics-tabs';
import { rangeQuery, type RangeParams } from './use-analytics';

export const ANALYTICS_TABS = [
  { key: 'overview', label: 'Overview', export: 'messages' },
  { key: 'messages', label: 'Messages', export: 'messages' },
  { key: 'inbox', label: 'Inbox', export: 'agents' },
  { key: 'ai', label: 'AI', export: 'ai' },
  { key: 'automations', label: 'Automations', export: 'automations' },
  { key: 'campaigns', label: 'Campaigns', export: 'campaigns' },
] as const satisfies ReadonlyArray<{ key: string; label: string; export: AnalyticsExportReport }>;
export type AnalyticsTabKey = (typeof ANALYTICS_TABS)[number]['key'];

const TAB_COMPONENTS: Record<AnalyticsTabKey, React.ComponentType<TabProps>> = {
  overview: OverviewTab,
  messages: MessagesTab,
  inbox: InboxTab,
  ai: AiTab,
  automations: AutomationsTab,
  campaigns: CampaignsTab,
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Reads tab and range from the URL so a report can be bookmarked or shared. */
function readParams(params: URLSearchParams): { tab: AnalyticsTabKey; range: RangeParams } {
  const tabParam = params.get('tab');
  const tab = (ANALYTICS_TABS.find((t) => t.key === tabParam)?.key ?? 'overview') as AnalyticsTabKey;
  const rangeParam = params.get('range');
  const preset = (ANALYTICS_RANGE_PRESETS as readonly string[]).includes(rangeParam ?? '') ? rangeParam! : DEFAULT_ANALYTICS_RANGE;
  const from = params.get('from') ?? undefined;
  const to = params.get('to') ?? undefined;
  if (preset === 'custom' && from && to && ISO_DATE.test(from) && ISO_DATE.test(to)) {
    return { tab, range: { range: 'custom', from, to } };
  }
  return { tab, range: { range: preset === 'custom' ? DEFAULT_ANALYTICS_RANGE : preset } };
}

export function AnalyticsClient({ canExport }: { canExport: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { tab, range } = readParams(new URLSearchParams(searchParams.toString()));
  const [reloadKey, setReloadKey] = React.useState(0);
  const [resolved, setResolved] = React.useState<AnalyticsRange | null>(null);
  const [exporting, setExporting] = React.useState(false);
  const [exportError, setExportError] = React.useState<string | null>(null);

  // Stable identity for the child hooks: only a real range change refetches.
  const rangeKey = rangeQuery(range);
  const stableRange = React.useMemo<RangeParams>(
    () => ({ range: range.range, from: range.from, to: range.to }),
    [range.range, range.from, range.to],
  );

  const navigate = (next: { tab?: AnalyticsTabKey; range?: RangeParams }) => {
    const params = new URLSearchParams();
    const nextTab = next.tab ?? tab;
    const nextRange = next.range ?? range;
    if (nextTab !== 'overview') params.set('tab', nextTab);
    if (nextRange.range !== DEFAULT_ANALYTICS_RANGE) params.set('range', nextRange.range);
    if (nextRange.range === 'custom') {
      if (nextRange.from) params.set('from', nextRange.from);
      if (nextRange.to) params.set('to', nextRange.to);
    }
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const onResolved = React.useCallback((next: AnalyticsRange) => setResolved(next), []);

  async function exportCsv() {
    const report = ANALYTICS_TABS.find((t) => t.key === tab)?.export ?? 'messages';
    setExporting(true);
    setExportError(null);
    try {
      const res = await fetch(`/api/backend/analytics/export/${report}?${rangeKey}`, { cache: 'no-store' });
      if (!res.ok) {
        setExportError(res.status === 403 ? 'Only workspace admins can export analytics.' : 'The export could not be created. Try again.');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `cloudvision-${report}-${resolved?.from ?? 'range'}-to-${resolved?.to ?? 'today'}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      setExportError('The export could not be created. Check your connection and try again.');
    } finally {
      setExporting(false);
    }
  }

  const Active = TAB_COMPONENTS[tab];

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">Analytics</h2>
          <p className="text-sm text-muted-foreground">What happened, how it performed, and where it failed.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setReloadKey((key) => key + 1)} aria-label="Refresh analytics">
            <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Refresh
          </Button>
          {canExport ? (
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={exporting}>
              <Download className="mr-1.5 h-4 w-4" aria-hidden="true" />
              {exporting ? 'Exporting…' : 'Export CSV'}
            </Button>
          ) : null}
        </div>
      </div>

      <RangePicker value={range} onChange={(next) => navigate({ range: next })} resolved={resolved} />
      {exportError ? (
        <p role="alert" className="text-sm text-red-700">
          {exportError}
        </p>
      ) : null}

      {/* Swipeable on phones; the scrollbar itself is hidden so the tab strip stays a clean line. */}
      <div className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden">
        <div role="tablist" aria-label="Analytics sections" className="flex min-w-max gap-1 border-b border-border">
          {ANALYTICS_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={t.key === tab}
              onClick={() => navigate({ tab: t.key })}
              className={cn(
                '-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors',
                t.key === tab
                  ? 'border-emerald-600 text-emerald-700'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div role="tabpanel" aria-label={ANALYTICS_TABS.find((t) => t.key === tab)?.label}>
        <Active key={tab} range={stableRange} reloadKey={reloadKey} onResolved={onResolved} />
      </div>
    </div>
  );
}
