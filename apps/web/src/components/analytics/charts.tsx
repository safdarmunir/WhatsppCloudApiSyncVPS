'use client';

import * as React from 'react';
import type { AnalyticsBucket } from '@cloudvision/shared/analytics';
import { formatBucket, formatCompact, formatCount } from './format';

/**
 * Small, dependency-free SVG charts for the analytics pages. The app had
 * no chart library and needs only three forms (trend line, stacked
 * columns, horizontal bars), so a library would cost more than it saves.
 *
 * Conventions (validated palette, see CHART_COLORS): one y-axis, thin 2px
 * lines, recessive grid, a legend whenever there is more than one series,
 * a hover tooltip on every mark, and a visually hidden table so the numbers
 * never depend on seeing the chart.
 */

/** Fixed categorical order — colour follows the series, never its rank. */
export const CHART_COLORS = {
  primary: '#059669', // emerald-600, CloudVision brand
  secondary: '#6366f1', // indigo-500
  tertiary: '#d97706', // amber-600
  critical: '#e11d48', // rose-600, reserved for failures
  muted: '#94a3b8', // slate-400
} as const;

export interface ChartSeries<K extends string> {
  key: K;
  label: string;
  color: string;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = React.useRef<T | null>(null);
  const [width, setWidth] = React.useState(0);
  React.useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next !== undefined) setWidth(Math.floor(next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** A "nice" axis maximum and 4 evenly spaced ticks. */
function niceScale(max: number): { top: number; ticks: number[] } {
  if (max <= 0) return { top: 4, ticks: [0, 1, 2, 3, 4] };
  const rough = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough) ?? rough;
  const nice = Math.max(1, Math.ceil(step));
  const top = nice * 4;
  return { top, ticks: [0, nice, nice * 2, nice * 3, top] };
}

function tickIndexes(count: number, maxTicks: number): number[] {
  if (count <= maxTicks) return Array.from({ length: count }, (_, i) => i);
  const step = (count - 1) / (maxTicks - 1);
  return Array.from({ length: maxTicks }, (_, i) => Math.round(i * step));
}

export function Legend<K extends string>({ series }: { series: Array<ChartSeries<K>> }) {
  if (series.length < 2) return null;
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-hidden="true">
      {series.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <span className="inline-block h-2 w-3 rounded-sm" style={{ backgroundColor: s.color }} />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

function ChartEmpty({ message, height }: { message: string; height: number }) {
  return (
    <div
      className="flex items-center justify-center rounded-lg border border-dashed border-border text-center text-sm text-muted-foreground"
      style={{ height }}
    >
      {message}
    </div>
  );
}

interface TooltipProps {
  x: number;
  width: number;
  title: string;
  rows: Array<{ label: string; value: string; color: string }>;
}

function Tooltip({ x, width, title, rows }: TooltipProps) {
  // Flip to the left of the cursor near the right edge so it never overflows.
  const flip = x > width - 170;
  return (
    <div
      role="presentation"
      className="pointer-events-none absolute top-1 z-10 min-w-[140px] rounded-lg border border-border bg-background px-3 py-2 text-xs shadow-lg"
      style={flip ? { right: Math.max(4, width - x + 10) } : { left: x + 10 }}
    >
      <p className="mb-1 font-medium text-foreground">{title}</p>
      {rows.map((row) => (
        <p key={row.label} className="flex items-center justify-between gap-4 text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: row.color }} />
            {row.label}
          </span>
          <span className="font-medium tabular-nums text-foreground">{row.value}</span>
        </p>
      ))}
    </div>
  );
}

function DataTable<K extends string>({
  caption,
  data,
  series,
  bucket,
}: {
  caption: string;
  data: Array<{ bucket: string } & Record<K, number>>;
  series: Array<ChartSeries<K>>;
  bucket: AnalyticsBucket;
}) {
  return (
    <table className="sr-only">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Period</th>
          {series.map((s) => (
            <th key={s.key} scope="col">
              {s.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.map((point) => (
          <tr key={point.bucket}>
            <th scope="row">{formatBucket(point.bucket, bucket, 'long')}</th>
            {series.map((s) => (
              <td key={s.key}>{point[s.key]}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const MARGIN = { top: 12, right: 12, bottom: 26, left: 40 };

export interface TrendChartProps<K extends string> {
  label: string;
  data: Array<{ bucket: string } & Record<K, number>>;
  series: Array<ChartSeries<K>>;
  bucket: AnalyticsBucket;
  height?: number;
  emptyMessage?: string;
}

/** Change over time: one 2px line per series, crosshair tooltip on hover. */
export function TrendChart<K extends string>({
  label,
  data,
  series,
  bucket,
  height = 240,
  emptyMessage = 'No activity in this period.',
}: TrendChartProps<K>) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = React.useState<number | null>(null);
  const hasData = data.some((point) => series.some((s) => point[s.key] > 0));

  const plotWidth = Math.max(0, width - MARGIN.left - MARGIN.right);
  const plotHeight = height - MARGIN.top - MARGIN.bottom;
  const { top, ticks } = niceScale(Math.max(0, ...data.flatMap((p) => series.map((s) => p[s.key]))));
  const x = (i: number) => MARGIN.left + (data.length <= 1 ? plotWidth / 2 : (i / (data.length - 1)) * plotWidth);
  const y = (v: number) => MARGIN.top + plotHeight - (v / top) * plotHeight;
  const labelTicks = tickIndexes(data.length, width < 480 ? 4 : 7);

  function onMove(event: React.PointerEvent<SVGRectElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const relative = event.clientX - rect.left;
    const index = data.length <= 1 ? 0 : Math.round((relative / rect.width) * (data.length - 1));
    setHover(Math.min(data.length - 1, Math.max(0, index)));
  }

  return (
    <figure className="space-y-3">
      {hasData ? <Legend series={series} /> : null}
      {/* Fixed height, and the SVG is taken out of flow: the measured width can then never be widened by what is drawn into it (a resize feedback loop in auto-sized grid columns). */}
      <div ref={ref} className="relative w-full min-w-0 overflow-hidden" style={{ height }}>
        {!hasData ? (
          <ChartEmpty message={emptyMessage} height={height} />
        ) : width > 0 ? (
          <>
            <svg width={width} height={height} role="img" aria-label={label} className="absolute left-0 top-0 block">
              {ticks.map((tick) => (
                <g key={tick}>
                  <line x1={MARGIN.left} x2={width - MARGIN.right} y1={y(tick)} y2={y(tick)} stroke="#e2e8f0" strokeWidth={1} />
                  <text x={MARGIN.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-slate-500 text-[10px]">
                    {formatCompact(tick)}
                  </text>
                </g>
              ))}
              {labelTicks.map((i) => (
                <text
                  key={i}
                  x={x(i)}
                  y={height - 8}
                  textAnchor={i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle'}
                  className="fill-slate-500 text-[10px]"
                >
                  {formatBucket(data[i]!.bucket, bucket)}
                </text>
              ))}
              {series.map((s) => (
                <path
                  key={s.key}
                  d={data.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p[s.key]).toFixed(1)}`).join(' ')}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
              {hover !== null ? (
                <g>
                  <line x1={x(hover)} x2={x(hover)} y1={MARGIN.top} y2={MARGIN.top + plotHeight} stroke="#94a3b8" strokeDasharray="3 3" />
                  {series.map((s) => (
                    <circle key={s.key} cx={x(hover)} cy={y(data[hover]![s.key])} r={4} fill={s.color} stroke="#ffffff" strokeWidth={2} />
                  ))}
                </g>
              ) : null}
              <rect
                x={MARGIN.left}
                y={MARGIN.top}
                width={plotWidth}
                height={plotHeight}
                fill="transparent"
                onPointerMove={onMove}
                onPointerDown={onMove}
                onPointerLeave={() => setHover(null)}
              />
            </svg>
            {hover !== null ? (
              <Tooltip
                x={x(hover)}
                width={width}
                title={formatBucket(data[hover]!.bucket, bucket, 'long')}
                rows={series.map((s) => ({ label: s.label, value: formatCount(data[hover]![s.key]), color: s.color }))}
              />
            ) : null}
          </>
        ) : (
          null
        )}
      </div>
      <DataTable caption={label} data={data} series={series} bucket={bucket} />
    </figure>
  );
}

export interface ColumnChartProps<K extends string> {
  label: string;
  data: Array<{ bucket: string } & Record<K, number>>;
  series: Array<ChartSeries<K>>;
  /** How to label a column: a date bucket, or the bucket string itself. */
  bucket: AnalyticsBucket | 'category';
  height?: number;
  emptyMessage?: string;
}

/** Stacked columns (or plain columns for one series), 2px gaps between segments. */
export function ColumnChart<K extends string>({
  label,
  data,
  series,
  bucket,
  height = 220,
  emptyMessage = 'No activity in this period.',
}: ColumnChartProps<K>) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = React.useState<number | null>(null);
  const total = (p: (typeof data)[number]) => series.reduce((sum, s) => sum + p[s.key], 0);
  const hasData = data.some((p) => total(p) > 0);
  const margin = bucket === 'category' ? { ...MARGIN, bottom: 30 } : MARGIN;
  const plotWidth = Math.max(0, width - margin.left - margin.right);
  const plotHeight = height - margin.top - margin.bottom;
  const { top, ticks } = niceScale(Math.max(0, ...data.map(total)));
  const slot = data.length > 0 ? plotWidth / data.length : 0;
  const barWidth = Math.max(2, Math.min(36, slot * 0.64));
  const y = (v: number) => margin.top + plotHeight - (v / top) * plotHeight;
  const labelFor = (b: string, style: 'short' | 'long') => (bucket === 'category' ? b : formatBucket(b, bucket, style));
  const labelTicks = bucket === 'category' ? data.map((_, i) => i) : tickIndexes(data.length, width < 480 ? 4 : 7);

  return (
    <figure className="space-y-3">
      {hasData ? <Legend series={series} /> : null}
      {/* Fixed height, and the SVG is taken out of flow: the measured width can then never be widened by what is drawn into it (a resize feedback loop in auto-sized grid columns). */}
      <div ref={ref} className="relative w-full min-w-0 overflow-hidden" style={{ height }}>
        {!hasData ? (
          <ChartEmpty message={emptyMessage} height={height} />
        ) : width > 0 ? (
          <>
            <svg width={width} height={height} role="img" aria-label={label} className="absolute left-0 top-0 block">
              {ticks.map((tick) => (
                <g key={tick}>
                  <line x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} stroke="#e2e8f0" strokeWidth={1} />
                  <text x={margin.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-slate-500 text-[10px]">
                    {formatCompact(tick)}
                  </text>
                </g>
              ))}
              {data.map((point, i) => {
                const cx = margin.left + slot * i + slot / 2;
                let stackTop = y(0);
                return (
                  <g
                    key={point.bucket}
                    onPointerEnter={() => setHover(i)}
                    onPointerDown={() => setHover(i)}
                    onPointerLeave={() => setHover(null)}
                  >
                    <rect x={margin.left + slot * i} y={margin.top} width={slot} height={plotHeight} fill={hover === i ? '#f1f5f9' : 'transparent'} />
                    {series.map((s) => {
                      const value = point[s.key];
                      if (value <= 0) return null;
                      const h = (value / top) * plotHeight;
                      const yTop = stackTop - h;
                      stackTop = yTop - 2; // 2px surface gap between stacked segments
                      return <rect key={s.key} x={cx - barWidth / 2} y={yTop} width={barWidth} height={Math.max(1, h - 1)} rx={Math.min(4, barWidth / 3)} fill={s.color} />;
                    })}
                  </g>
                );
              })}
              {labelTicks.map((i) => (
                <text key={i} x={margin.left + slot * i + slot / 2} y={height - 10} textAnchor="middle" className="fill-slate-500 text-[10px]">
                  {labelFor(data[i]!.bucket, 'short')}
                </text>
              ))}
            </svg>
            {hover !== null ? (
              <Tooltip
                x={margin.left + slot * hover + slot / 2}
                width={width}
                title={labelFor(data[hover]!.bucket, 'long')}
                rows={series.map((s) => ({ label: s.label, value: formatCount(data[hover]![s.key]), color: s.color }))}
              />
            ) : null}
          </>
        ) : (
          null
        )}
      </div>
      {bucket === 'category' ? (
        <table className="sr-only">
          <caption>{label}</caption>
          <tbody>
            {data.map((point) => (
              <tr key={point.bucket}>
                <th scope="row">{point.bucket}</th>
                {series.map((s) => (
                  <td key={s.key}>{point[s.key]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <DataTable caption={label} data={data} series={series} bucket={bucket} />
      )}
    </figure>
  );
}

export interface BarListRow {
  key: string;
  label: string;
  value: number;
  /** Optional right-hand detail, e.g. a rate. */
  detail?: string;
  color?: string;
}

/**
 * Magnitude by category: horizontal bars with direct value labels, so the
 * number is always readable without hovering. Single hue by default.
 */
export function BarList({
  label,
  rows,
  emptyMessage = 'Nothing to show for this period.',
  valueFormatter = formatCount,
}: {
  label: string;
  rows: BarListRow[];
  emptyMessage?: string;
  valueFormatter?: (value: number) => string;
}) {
  const max = Math.max(0, ...rows.map((row) => row.value));
  if (max <= 0) {
    return <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>;
  }
  return (
    <ul className="space-y-2.5" aria-label={label}>
      {rows.map((row) => (
        <li key={row.key} title={`${row.label}: ${valueFormatter(row.value)}${row.detail ? ` · ${row.detail}` : ''}`}>
          <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate text-foreground">{row.label}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              <span className="font-medium text-foreground">{valueFormatter(row.value)}</span>
              {row.detail ? <span className="ml-2 text-xs">{row.detail}</span> : null}
            </span>
          </div>
          <div className="h-2 w-full rounded-full bg-muted">
            <div
              className="h-2 rounded-full"
              style={{ width: `${row.value > 0 ? Math.max(2, (row.value / max) * 100) : 0}%`, backgroundColor: row.color ?? CHART_COLORS.primary }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
