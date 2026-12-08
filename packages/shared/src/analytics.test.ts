import { describe, expect, it } from 'vitest';
import {
  analyticsRangeQuerySchema,
  AnalyticsRangeError,
  calendarDateIn,
  compared,
  csvCell,
  deliveryRates,
  percentChange,
  ratio,
  resolveAnalyticsRange,
  responseTimeBucket,
  toCsv,
  zonedMidnight,
} from './analytics';
import { hasPermission, PERMISSIONS } from './permissions';

const query = (input: Record<string, unknown>) => analyticsRangeQuerySchema.parse(input);

describe('analytics date ranges', () => {
  // 2026-09-24 21:30 UTC is already 2026-09-25 02:30 in Karachi (UTC+5).
  const now = new Date('2026-09-24T21:30:00Z');

  it('defaults to the last 30 days', () => {
    const range = resolveAnalyticsRange(query({}), 'UTC', now);
    expect(range.preset).toBe('last_30_days');
    expect(range.from).toBe('2026-08-26');
    expect(range.to).toBe('2026-09-24');
    expect(range.days).toBe(30);
    expect(range.bucket).toBe('day');
  });

  it('19. uses the workspace day, not the UTC day, for boundaries', () => {
    const karachi = resolveAnalyticsRange(query({ range: 'today' }), 'Asia/Karachi', now);
    expect(karachi.from).toBe('2026-09-25');
    // Local midnight in Karachi is 19:00 UTC the evening before.
    expect(karachi.start).toBe('2026-09-24T19:00:00.000Z');
    expect(karachi.end).toBe('2026-09-25T19:00:00.000Z');
    expect(karachi.bucket).toBe('hour');

    const utc = resolveAnalyticsRange(query({ range: 'today' }), 'UTC', now);
    expect(utc.from).toBe('2026-09-24');
    expect(utc.start).toBe('2026-09-24T00:00:00.000Z');
  });

  it('handles a DST transition day without losing or gaining an hour', () => {
    // New York leaves DST on 2026-11-01: that local day is 25 hours long.
    const start = zonedMidnight('2026-11-01', 'America/New_York');
    const end = zonedMidnight('2026-11-02', 'America/New_York');
    expect(start.toISOString()).toBe('2026-11-01T04:00:00.000Z');
    expect(end.toISOString()).toBe('2026-11-02T05:00:00.000Z');
    expect(calendarDateIn(new Date('2026-11-01T04:30:00Z'), 'America/New_York')).toBe('2026-11-01');
  });

  it('resolves yesterday, this month and last month as calendar periods', () => {
    expect(resolveAnalyticsRange(query({ range: 'yesterday' }), 'UTC', now)).toMatchObject({
      from: '2026-09-23',
      to: '2026-09-23',
    });
    expect(resolveAnalyticsRange(query({ range: 'this_month' }), 'UTC', now)).toMatchObject({
      from: '2026-09-01',
      to: '2026-09-24',
    });
    expect(resolveAnalyticsRange(query({ range: 'last_month' }), 'UTC', now)).toMatchObject({
      from: '2026-08-01',
      to: '2026-08-31',
      days: 31,
    });
  });

  it('9. compares with the equal-length period immediately before', () => {
    const range = resolveAnalyticsRange(query({ range: 'last_month' }), 'UTC', now);
    expect(range.previousStart).toBe('2026-07-01T00:00:00.000Z');
    expect(range.previousEnd).toBe('2026-08-01T00:00:00.000Z');
  });

  it('9. compares an in-progress period with the same elapsed span only', () => {
    // Today is 21.5 hours old, so yesterday is compared over its first 21.5 hours.
    const range = resolveAnalyticsRange(query({ range: 'today' }), 'UTC', now);
    expect(range.previousStart).toBe('2026-09-23T00:00:00.000Z');
    expect(range.previousEnd).toBe('2026-09-23T21:30:00.000Z');
  });

  it('27. validates custom ranges', () => {
    expect(() => query({ range: 'custom', from: '2026-02-30', to: '2026-03-01' })).toThrow();
    expect(() => query({ range: 'custom', from: 'yesterday', to: '2026-03-01' })).toThrow();
    expect(() => resolveAnalyticsRange(query({ range: 'custom', from: '2026-09-10' }), 'UTC', now)).toThrow(
      AnalyticsRangeError,
    );
    expect(() =>
      resolveAnalyticsRange(query({ range: 'custom', from: '2026-09-10', to: '2026-09-01' }), 'UTC', now),
    ).toThrow('on or before');
    expect(() =>
      resolveAnalyticsRange(query({ range: 'custom', from: '2026-10-01', to: '2026-10-02' }), 'UTC', now),
    ).toThrow('future');
    expect(() =>
      resolveAnalyticsRange(query({ range: 'custom', from: '2024-01-01', to: '2026-09-01' }), 'UTC', now),
    ).toThrow('at most 366 days');
  });

  it('clamps a custom end date in the future to today and picks a sensible bucket', () => {
    const range = resolveAnalyticsRange(query({ range: 'custom', from: '2026-01-01', to: '2026-12-31' }), 'UTC', now);
    expect(range.to).toBe('2026-09-24');
    expect(range.bucket).toBe('week');
  });

  it('falls back to UTC for an unknown time zone', () => {
    expect(resolveAnalyticsRange(query({}), 'Mars/Olympus', now).timeZone).toBe('UTC');
  });
});

describe('analytics formulas', () => {
  it('1-3. delivery, read and failure rates use the documented denominators', () => {
    // 10 attempted: 7 delivered (4 of them read), 2 failed, 1 accepted but unconfirmed.
    const rates = deliveryRates({ attempted: 10, delivered: 7, read: 4, failed: 2 });
    expect(rates.deliveryRate).toBeCloseTo(0.7);
    expect(rates.readRate).toBeCloseTo(4 / 7);
    expect(rates.failureRate).toBeCloseTo(0.2);
  });

  it('10. an empty denominator produces null, never NaN or Infinity', () => {
    expect(ratio(0, 0)).toBeNull();
    expect(ratio(5, 0)).toBeNull();
    expect(deliveryRates({ attempted: 0, delivered: 0, read: 0, failed: 0 })).toEqual({
      deliveryRate: null,
      readRate: null,
      failureRate: null,
    });
    // Delivered but none read is a real 0%, not "no data".
    expect(deliveryRates({ attempted: 3, delivered: 3, read: 0, failed: 0 }).readRate).toBe(0);
  });

  it('9. percent change is withheld when the previous period is empty', () => {
    expect(percentChange(12, 10)).toBeCloseTo(0.2);
    expect(percentChange(5, 10)).toBeCloseTo(-0.5);
    expect(percentChange(5, 0)).toBeNull();
    expect(percentChange(null, 4)).toBeNull();
    expect(compared(3, null)).toEqual({ value: 3, previous: null, change: null });
  });

  it('9. percent change is withheld when the previous period is too small to mean anything', () => {
    // 2 -> 143 is "+7050%": true, and useless. The previous value is still reported.
    expect(compared(143, 2)).toEqual({ value: 143, previous: 2, change: null });
    expect(compared(12, 10).change).toBeCloseTo(0.2);
    expect(compared(12, 9).change).toBeNull();
    expect(percentChange(12, 2, 1)).toBeCloseTo(5);
  });

  it('23. buckets response times at the documented edges', () => {
    expect(responseTimeBucket(0)).toBe('under_1m');
    expect(responseTimeBucket(59_999)).toBe('under_1m');
    expect(responseTimeBucket(60_000)).toBe('1_5m');
    expect(responseTimeBucket(5 * 60_000)).toBe('5_15m');
    expect(responseTimeBucket(15 * 60_000)).toBe('15_60m');
    expect(responseTimeBucket(60 * 60_000)).toBe('over_60m');
  });
});

describe('analytics CSV', () => {
  it('51. neutralises spreadsheet formulas and quotes delimiters', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1 555')).toBe("'+1 555");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tcmd')).toBe("'\tcmd");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(-2)).toBe('-2');
    expect(csvCell(Number.NaN)).toBe('');
    expect(csvCell(null)).toBe('');
    expect(toCsv(['a', 'b'], [[1, 'x']])).toBe('a,b\r\n1,x\r\n');
  });
});

describe('analytics permissions', () => {
  it('53. agents may view, only admins may export, viewers see neither', () => {
    expect(hasPermission('AGENT', PERMISSIONS.ANALYTICS_VIEW)).toBe(true);
    expect(hasPermission('VIEWER', PERMISSIONS.ANALYTICS_VIEW)).toBe(false);
    expect(hasPermission('AGENT', PERMISSIONS.ANALYTICS_EXPORT)).toBe(false);
    expect(hasPermission('MANAGER', PERMISSIONS.ANALYTICS_EXPORT)).toBe(false);
    expect(hasPermission('COMPANY_ADMIN', PERMISSIONS.ANALYTICS_EXPORT)).toBe(true);
    expect(hasPermission('AGENT', PERMISSIONS.ANALYTICS_EXPORT, [{ permission: 'analytics:export', effect: 'ALLOW' }])).toBe(
      true,
    );
  });
});
