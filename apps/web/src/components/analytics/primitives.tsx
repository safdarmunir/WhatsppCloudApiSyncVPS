'use client';

import * as React from 'react';
import { ChevronLeft, ChevronRight, Info } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button, Card, cn, Skeleton } from '@cloudvision/ui';
import {
  ANALYTICS_RANGE_LABELS,
  ANALYTICS_RANGE_PRESETS,
  type AnalyticsPage,
  type AnalyticsRange,
  type AnalyticsRangePreset,
  type ComparedMetric,
} from '@cloudvision/shared/analytics';
import { EMPTY, formatChange, formatDay } from './format';
import type { AnalyticsState, RangeParams } from './use-analytics';

// --- KPI -----------------------------------------------------------------------

export interface KpiCardProps {
  icon: LucideIcon;
  label: string;
  metric?: ComparedMetric;
  value?: string;
  /** Formats the current and previous values for display. */
  format: (value: number | null) => string;
  hint?: string;
}

/**
 * One headline number. The change against the previous period is shown in
 * neutral ink — a rise in "failed" and a rise in "delivered" are both just
 * facts here, never coloured as good or bad — and only when it means
 * something (see compared() in @cloudvision/shared).
 */
export function KpiCard({ icon: Icon, label, metric, value, format, hint }: KpiCardProps) {
  const change = metric ? formatChange(metric.change) : null;
  const display = value ?? (metric ? format(metric.value) : EMPTY);
  return (
    <Card className="flex h-full flex-col gap-2 p-4" title={hint}>
      {/* Two-line minimum so values line up across cards whose labels wrap. */}
      <div className="flex min-h-10 items-center gap-2 text-sm font-medium text-muted-foreground">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-emerald-50 text-emerald-700">
          <Icon className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="leading-tight">{label}</span>
      </div>
      <p className="text-2xl font-semibold tabular-nums tracking-tight text-foreground">{display}</p>
      {metric ? (
        <p className="text-xs text-muted-foreground">
          {change !== null ? (
            <>
              <span className="font-medium text-slate-700">{change}</span> vs previous period
            </>
          ) : metric.previous !== null && metric.previous !== undefined ? (
            <>Previous period: {format(metric.previous)}</>
          ) : (
            'No previous period data'
          )}
        </p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </Card>
  );
}

export function KpiSkeleton({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <Card key={i} className="space-y-3 p-4">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-7 w-16" />
          <Skeleton className="h-3 w-28" />
        </Card>
      ))}
    </>
  );
}

// --- sections -------------------------------------------------------------------

export function SectionCard({
  title,
  description,
  action,
  children,
  className,
}: {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn('min-w-0 p-4 sm:p-5', className)}>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-base font-semibold text-foreground">{title}</h3>
          {description ? <p className="mt-0.5 text-sm text-muted-foreground">{description}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </Card>
  );
}

/** Renders a section's own loading and error states so one failure stays local. */
export function Loaded<T>({
  state,
  skeleton = <Skeleton className="h-40 w-full" />,
  children,
}: {
  state: AnalyticsState<T>;
  skeleton?: React.ReactNode;
  children: (data: T) => React.ReactNode;
}) {
  if (state.error) {
    return (
      <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
        {state.error}
      </p>
    );
  }
  if (!state.data) return <>{skeleton}</>;
  return <div className={cn('transition-opacity', state.loading && 'opacity-60')}>{children(state.data)}</div>;
}

export function Note({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-xs text-muted-foreground">
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0" title={hint}>
      <p className="text-xs leading-tight text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}

// --- server-paginated table --------------------------------------------------------

export interface Column<Row> {
  key: string;
  header: string;
  align?: 'left' | 'right';
  render: (row: Row) => React.ReactNode;
  className?: string;
}

export function PagedTable<Row>({
  label,
  state,
  columns,
  rowKey,
  page,
  onPage,
  emptyMessage,
}: {
  label: string;
  state: AnalyticsState<AnalyticsPage<Row>>;
  columns: Array<Column<Row>>;
  rowKey: (row: Row) => string;
  page: number;
  onPage: (page: number) => void;
  emptyMessage: string;
}) {
  return (
    <Loaded state={state} skeleton={<Skeleton className="h-48 w-full" />}>
      {(data) => {
        const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
        if (data.total === 0) {
          return <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>;
        }
        return (
          <div className="space-y-3">
            <div className="-mx-4 overflow-x-auto sm:mx-0">
              <table className="w-full min-w-[640px] text-sm" aria-label={label}>
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    {columns.map((column) => (
                      <th
                        key={column.key}
                        scope="col"
                        className={cn('whitespace-nowrap px-4 py-2 font-medium', column.align === 'right' ? 'text-right' : 'text-left')}
                      >
                        {column.header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => (
                    <tr key={rowKey(row)} className="border-b border-border/60 last:border-0 hover:bg-muted/40">
                      {columns.map((column) => (
                        <td
                          key={column.key}
                          className={cn('px-4 py-2.5 align-top', column.align === 'right' ? 'whitespace-nowrap text-right tabular-nums' : 'text-left', column.className)}
                        >
                          {column.render(row)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pages > 1 ? (
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  Page {data.page} of {pages} · {data.total.toLocaleString()} rows
                </span>
                <div className="flex gap-1">
                  <Button variant="outline" size="sm" onClick={() => onPage(page - 1)} disabled={page <= 1} aria-label="Previous page">
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => onPage(page + 1)} disabled={page >= pages} aria-label="Next page">
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        );
      }}
    </Loaded>
  );
}

// --- range picker ------------------------------------------------------------------

export function RangePicker({
  value,
  onChange,
  resolved,
}: {
  value: RangeParams;
  onChange: (next: RangeParams) => void;
  resolved: AnalyticsRange | null;
}) {
  const [from, setFrom] = React.useState(value.from ?? resolved?.from ?? '');
  const [to, setTo] = React.useState(value.to ?? resolved?.to ?? '');
  const today = new Date().toISOString().slice(0, 10);

  React.useEffect(() => {
    if (value.range !== 'custom' && resolved) {
      setFrom(resolved.from);
      setTo(resolved.to);
    }
  }, [value.range, resolved]);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="sr-only" htmlFor="analytics-range">
        Date range
      </label>
      <select
        id="analytics-range"
        value={value.range}
        onChange={(event) => {
          const next = event.target.value as AnalyticsRangePreset;
          if (next === 'custom') onChange({ range: 'custom', from: from || resolved?.from, to: to || resolved?.to });
          else onChange({ range: next });
        }}
        className="h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
      >
        {ANALYTICS_RANGE_PRESETS.map((preset) => (
          <option key={preset} value={preset}>
            {ANALYTICS_RANGE_LABELS[preset]}
          </option>
        ))}
      </select>
      {value.range === 'custom' ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (from && to) onChange({ range: 'custom', from, to });
          }}
        >
          <input
            type="date"
            aria-label="From"
            value={from}
            max={to || today}
            onChange={(event) => setFrom(event.target.value)}
            className="h-9 rounded-md border border-border bg-background px-2 text-sm"
          />
          <span className="text-xs text-muted-foreground">to</span>
          <input
            type="date"
            aria-label="To"
            value={to}
            min={from || undefined}
            max={today}
            onChange={(event) => setTo(event.target.value)}
            className="h-9 rounded-md border border-border bg-background px-2 text-sm"
          />
          <Button type="submit" size="sm" variant="outline" disabled={!from || !to}>
            Apply
          </Button>
        </form>
      ) : null}
      {resolved ? (
        <span className="text-xs text-muted-foreground">
          {resolved.from === resolved.to ? formatDay(resolved.from) : `${formatDay(resolved.from)} – ${formatDay(resolved.to)}`} ·{' '}
          {resolved.timeZone}
        </span>
      ) : null}
    </div>
  );
}
