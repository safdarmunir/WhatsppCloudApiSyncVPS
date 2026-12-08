/**
 * Dependency-free zoned-datetime <-> UTC-instant conversion for campaign
 * scheduling. `Campaign.scheduledAt` is stored as a plain absolute instant
 * (see packages/database/prisma/schema.prisma) — there is no per-campaign
 * timezone column, so a chosen IANA zone only ever needs to exist here, as
 * the thing that turns a wall-clock "2026-09-01 14:30 in Asia/Karachi" into
 * the correct UTC ISO string before it's sent to the API. No new DB field.
 */

/**
 * Real IANA zone list from the runtime (no hardcoded/stale list) — falls
 * back to a small curated set on an old browser without
 * Intl.supportedValuesOf. "UTC" is prepended explicitly: it's a perfectly
 * valid zone for Intl.DateTimeFormat, but most engines'
 * supportedValuesOf('timeZone') omits the bare "UTC" identifier (only
 * "Etc/UTC" and friends appear) — without this, CampaignSettings'
 * 'UTC' default wouldn't match any <option>, and the <select> would
 * silently fall back to displaying whatever zone sorts first.
 */
export function listTimezones(): string[] {
  try {
    if (typeof Intl.supportedValuesOf === 'function') {
      const zones = Intl.supportedValuesOf('timeZone');
      return zones.includes('UTC') ? zones : ['UTC', ...zones];
    }
  } catch {
    // fall through to the static fallback below
  }
  return [
    'UTC',
    'America/New_York',
    'America/Chicago',
    'America/Denver',
    'America/Los_Angeles',
    'Europe/London',
    'Europe/Paris',
    'Europe/Berlin',
    'Asia/Karachi',
    'Asia/Dubai',
    'Asia/Kolkata',
    'Asia/Dhaka',
    'Asia/Singapore',
    'Asia/Shanghai',
    'Asia/Tokyo',
    'Australia/Sydney',
  ];
}

export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Converts a `YYYY-MM-DD` date and `HH:mm` time, interpreted as wall-clock
 * time in `timeZone`, to a UTC ISO instant. Correct across DST because the
 * target zone's actual offset is re-derived for this specific date rather
 * than assumed — the standard "format a guess, measure the drift, correct
 * it" technique (what libraries like date-fns-tz do internally).
 */
export function zonedDateTimeToUtcIso(dateStr: string, timeStr: string, timeZone: string): string | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(timeStr);
  if (!dateMatch || !timeMatch) return null;

  const [, y, mo, d] = dateMatch;
  const [, h, mi] = timeMatch;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);

  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return null;
  }

  const parts = formatter.formatToParts(new Date(naiveUtcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asIfUtcMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const driftMs = asIfUtcMs - naiveUtcMs;

  return new Date(naiveUtcMs - driftMs).toISOString();
}

/** Reverse of zonedDateTimeToUtcIso — splits a UTC ISO instant back into the `YYYY-MM-DD` date and `HH:mm` time it represents in `timeZone`, for redisplaying an already-scheduled campaign in the current timezone selection. */
export function utcIsoToZonedParts(iso: string, timeZone: string): { date: string; time: string } | null {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return null;

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return null;
  }

  const parts = formatter.formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}
