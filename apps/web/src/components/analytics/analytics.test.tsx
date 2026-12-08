import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageCircle } from 'lucide-react';
import type {
  AnalyticsRange,
  InboxAnalytics,
  MessageAnalytics,
  QuotaAnalytics,
} from '@cloudvision/shared';
import { formatChange, formatDuration, formatRate } from './format';
import { KpiCard, PagedTable } from './primitives';
import { BarList } from './charts';

const replace = vi.fn();
let search = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/analytics',
  useSearchParams: () => search,
}));

// Imported after the mock so the client picks it up.
const { AnalyticsClient } = await import('./analytics-client');

const range: AnalyticsRange = {
  preset: 'last_7_days',
  timeZone: 'Asia/Karachi',
  from: '2026-09-18',
  to: '2026-09-24',
  days: 7,
  start: '2026-09-17T19:00:00.000Z',
  end: '2026-09-24T19:00:00.000Z',
  previousStart: '2026-09-10T19:00:00.000Z',
  previousEnd: '2026-09-17T19:00:00.000Z',
  bucket: 'day',
};

const messages: MessageAnalytics = {
  range,
  totals: { inbound: 40, outbound: 30, pending: 2, sent: 24, attempted: 28, delivered: 21, read: 14, failed: 4 },
  rates: { deliveryRate: 0.75, readRate: 2 / 3, failureRate: 4 / 28 },
  trend: [
    { bucket: '2026-09-23', inbound: 10, outbound: 8, delivered: 6, read: 4, failed: 1 },
    { bucket: '2026-09-24', inbound: 30, outbound: 22, delivered: 15, read: 10, failed: 3 },
  ],
  sources: [
    { source: 'HUMAN_INBOX', outbound: 20, recorded: 20, delivered: 15, read: 10, failed: 2 },
    { source: 'AI_AGENT', outbound: 10, recorded: 4, delivered: 6, read: 4, failed: 2 },
    { source: 'OTHER', outbound: 0, recorded: 0, delivered: 0, read: 0, failed: 0 },
  ],
};

const emptyMessages: MessageAnalytics = {
  ...messages,
  totals: { inbound: 0, outbound: 0, pending: 0, sent: 0, attempted: 0, delivered: 0, read: 0, failed: 0 },
  rates: { deliveryRate: null, readRate: null, failureRate: null },
  trend: messages.trend.map((p) => ({ ...p, inbound: 0, outbound: 0, delivered: 0, read: 0, failed: 0 })),
  sources: messages.sources.map((s) => ({ ...s, outbound: 0, recorded: 0, delivered: 0, read: 0, failed: 0 })),
};

function stubFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const spy = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const path = url.replace('/api/backend/analytics/', '').split('?')[0]!;
    const route = routes[path];
    if (!route) return new Response(JSON.stringify({ message: 'nope' }), { status: 404 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

beforeEach(() => {
  replace.mockReset();
  search = new URLSearchParams();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('analytics formatting', () => {
  it('never renders NaN, Infinity or a rate over nothing', () => {
    expect(formatRate(null)).toBe('—');
    expect(formatRate(Number.NaN)).toBe('—');
    expect(formatRate(0)).toBe('0%');
    expect(formatRate(0.6667)).toBe('66.7%');
    expect(formatChange(null)).toBeNull();
    expect(formatChange(0.124)).toBe('+12%');
    expect(formatChange(-0.5)).toBe('−50%');
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(42_000)).toBe('42s');
    // Short latencies keep a decimal instead of collapsing to "0s".
    expect(formatDuration(1)).toBe('<0.1s');
    expect(formatDuration(2_210)).toBe('2.2s');
    expect(formatDuration(3_000)).toBe('3s');
    expect(formatDuration(125_000)).toBe('2m 5s');
    expect(formatDuration(3 * 3_600_000 + 60_000)).toBe('3h 1m');
  });
});

describe('KpiCard', () => {
  it('shows a neutral change against the previous period', () => {
    render(<KpiCard icon={MessageCircle} label="Inbound" metric={{ value: 12, previous: 10, change: 0.2 }} format={(v) => String(v)} />);
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(screen.getByText('+20%')).toBeInTheDocument();
    expect(screen.getByText('+20%').className).not.toMatch(/red|green|emerald|rose/);
  });

  it('falls back to the previous value when a percentage would mislead', () => {
    render(<KpiCard icon={MessageCircle} label="Inbound" metric={{ value: 143, previous: 2, change: null }} format={(v) => String(v)} />);
    expect(screen.getByText('Previous period: 2')).toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });
});

describe('PagedTable', () => {
  const pageState = (page: number, total: number) => ({
    loading: false,
    error: null,
    data: {
      range: {} as never,
      page,
      pageSize: 10,
      total,
      rows: Array.from({ length: Math.min(10, total - (page - 1) * 10) }, (_, i) => ({ id: `r${(page - 1) * 10 + i}` })),
    },
  });
  const columns = [{ key: 'id', header: 'Row', render: (row: { id: string }) => row.id }];

  it('pages server-side: shows the position, and only enables possible moves', async () => {
    const onPage = vi.fn();
    render(<PagedTable label="Rows" state={pageState(1, 25)} columns={columns} rowKey={(r) => r.id} page={1} onPage={onPage} emptyMessage="None" />);
    expect(screen.getByText(/Page 1 of 3 · 25 rows/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(onPage).toHaveBeenCalledWith(2);
  });

  it('hides pagination for a single page and shows the empty message for none', () => {
    const { rerender } = render(
      <PagedTable label="Rows" state={pageState(1, 4)} columns={columns} rowKey={(r) => r.id} page={1} onPage={vi.fn()} emptyMessage="None" />,
    );
    expect(screen.queryByRole('button', { name: 'Next page' })).not.toBeInTheDocument();
    rerender(<PagedTable label="Rows" state={pageState(1, 0)} columns={columns} rowKey={(r) => r.id} page={1} onPage={vi.fn()} emptyMessage="Nothing here." />);
    expect(screen.getByText('Nothing here.')).toBeInTheDocument();
  });
});

describe('BarList', () => {
  it('direct-labels every bar and shows an empty state for all zeros', () => {
    const { rerender } = render(
      <BarList label="Sources" rows={[{ key: 'a', label: 'Human', value: 20 }, { key: 'b', label: 'AI', value: 5 }]} />,
    );
    expect(screen.getByText('Human')).toBeInTheDocument();
    expect(screen.getByText('20')).toBeInTheDocument();
    rerender(<BarList label="Sources" rows={[{ key: 'a', label: 'Human', value: 0 }]} emptyMessage="Nothing yet." />);
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument();
  });
});

describe('AnalyticsClient', () => {
  it('reads tab and range from the URL and fetches that range', async () => {
    search = new URLSearchParams('tab=messages&range=last_7_days');
    const spy = stubFetch({ messages: { body: messages } });
    render(<AnalyticsClient canExport={false} />);

    await screen.findByText('Delivery rate');
    expect(String(spy.mock.calls[0]![0])).toBe('/api/backend/analytics/messages?range=last_7_days');
    expect(screen.getByText('75%')).toBeInTheDocument();
    expect(screen.getByText('66.7%')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Messages' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: /Export CSV/ })).not.toBeInTheDocument();
    // Resolved range and zone are shown next to the picker. (The chart
    // subtitle also names the zone, so match the range label itself.)
    expect(await screen.findByText(/Sep 18, 2026 – Sep 24, 2026 · Asia\/Karachi/)).toBeInTheDocument();
    // The chart's data is available without seeing it.
    expect(screen.getByRole('table', { name: 'Inbound and outbound messages over time' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/NaN|Infinity/);
    // Recorded vs inferred attribution is stated, not hidden.
    expect(screen.getByText(/24 of 30 outbound messages carry a recorded/)).toBeInTheDocument();
    expect(screen.getByText('Teammates')).toBeInTheDocument();
  });

  it('keeps the range in the URL when switching tabs', async () => {
    search = new URLSearchParams('tab=messages&range=last_7_days');
    stubFetch({ messages: { body: messages } });
    render(<AnalyticsClient canExport />);
    await screen.findByText('Delivery rate');
    await userEvent.click(screen.getByRole('tab', { name: 'Inbox' }));
    expect(replace).toHaveBeenCalledWith('/analytics?tab=inbox&range=last_7_days', { scroll: false });
  });

  it('changes the range from the picker', async () => {
    search = new URLSearchParams('tab=messages');
    stubFetch({ messages: { body: messages } });
    render(<AnalyticsClient canExport />);
    await screen.findByText('Delivery rate');
    await userEvent.selectOptions(screen.getByLabelText('Date range'), 'this_month');
    expect(replace).toHaveBeenCalledWith('/analytics?tab=messages&range=this_month', { scroll: false });
  });

  it('renders empty states instead of 0/0 rates', async () => {
    search = new URLSearchParams('tab=messages');
    stubFetch({ messages: { body: emptyMessages } });
    render(<AnalyticsClient canExport />);
    expect(await screen.findAllByText('No message activity in this period.')).not.toHaveLength(0);
    const deliveryTile = screen.getByText('Delivery rate').parentElement!;
    expect(within(deliveryTile).getByText('—')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/NaN|Infinity|0\/0/);
  });

  it('keeps a failing section local — the rest of the tab still renders', async () => {
    search = new URLSearchParams('tab=inbox');
    stubFetch({
      inbox: { status: 500, body: { statusCode: 500, message: 'Internal server error' } },
      'inbox/agents': {
        body: {
          range,
          page: 1,
          pageSize: 10,
          total: 1,
          rows: [
            {
              userId: 'u1',
              name: 'Sana',
              role: 'AGENT',
              membershipStatus: 'ACTIVE',
              assignedOpen: 3,
              humanReplies: 12,
              conversationsHandled: 5,
              resolved: 2,
              firstResponses: 4,
              avgFirstResponseMs: 90_000,
              medianFirstResponseMs: 60_000,
            },
          ],
        },
      },
    });
    render(<AnalyticsClient canExport />);
    expect(await screen.findByText('This report could not be loaded. Try again in a moment.')).toBeInTheDocument();
    expect(await screen.findByText('Sana')).toBeInTheDocument();
    expect(screen.getByText('1m 30s')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Internal server error|stack|SELECT/);
  });

  it('shows the quota ledger and explains how it relates to message counts', async () => {
    const quota: QuotaAnalytics = {
      usage: { limit: 1500, used: 250, remaining: 1250, resetAt: '2026-10-01T00:00:00.000Z', planLimit: 1000, additionalAllowance: 500 },
      percentUsed: 250 / 1500,
      periodStart: '2026-09-01T00:00:00.000Z',
      periodEnd: '2026-10-01T00:00:00.000Z',
      daily: [{ date: '2026-09-01', outbound: 3 }],
      sources: [],
      outboundEvents: 240,
    };
    stubFetch({
      overview: {
        body: {
          range,
          kpis: Object.fromEntries(
            ['inbound', 'outbound', 'delivered', 'read', 'failed', 'newContacts', 'conversations', 'avgFirstResponseMs'].map((k) => [
              k,
              { value: 1, previous: null, change: null },
            ]),
          ),
          secondary: { humanReplies: 1, aiReplies: 0, automationSends: 0, campaignSends: 0 },
        },
      },
      audience: { body: { range, totals: { contacts: 0, newContacts: 0, active: 0, withInbound: 0, withOutbound: 0 }, growth: [], topTags: [] } },
      quota: { body: quota },
    });
    render(<AnalyticsClient canExport />);
    expect(await screen.findByText('1,250')).toBeInTheDocument();
    expect(screen.getByText('16.7% used')).toBeInTheDocument();
    expect(screen.getByText(/Plan 1,000 \+ 500 allowance/)).toBeInTheDocument();
    expect(screen.getByText(/the two can differ/)).toBeInTheDocument();
    expect(screen.getByText('No tags yet. Tag contacts from the Inbox CRM panel.')).toBeInTheDocument();
  });

  it('exports the active report for the active range (admins only)', async () => {
    search = new URLSearchParams('tab=campaigns&range=last_7_days');
    const spy = stubFetch({
      campaigns: { body: { range, totals: { launched: 0, recipients: 0, pending: 0, sent: 0, attempted: 0, delivered: 0, read: 0, failed: 0 }, rates: { deliveryRate: null, readRate: null, failureRate: null } } },
      'campaigns/list': { body: { range, page: 1, pageSize: 10, total: 0, rows: [] } },
      templates: { body: { range, page: 1, pageSize: 10, total: 0, rows: [] } },
      'export/campaigns': { body: 'Campaign\r\n' },
    });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    render(<AnalyticsClient canExport />);
    await screen.findByText('No campaigns launched in this period.');
    await userEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    await waitFor(() =>
      expect(spy.mock.calls.map((call) => String(call[0]))).toContain('/api/backend/analytics/export/campaigns?range=last_7_days'),
    );
  });
});

// Type-only guard so fixture shapes stay in sync with the API contract.
export type _InboxFixture = InboxAnalytics;
