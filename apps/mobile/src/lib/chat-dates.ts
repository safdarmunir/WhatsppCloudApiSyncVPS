/** Presentation-only date helpers for the chat screen (WhatsApp-style "Today" / "Yesterday" / "Aug 7" separators). */

const dayFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const dayWithYearFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function formatDateSeparator(iso: string, now: Date = new Date()): string {
  const date = startOfDay(new Date(iso));
  const today = startOfDay(now);
  const diffDays = Math.round((today.getTime() - date.getTime()) / (24 * 60 * 60 * 1000));

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return date.getFullYear() === today.getFullYear() ? dayFormatter.format(date) : dayWithYearFormatter.format(date);
}

export function formatBubbleTime(iso: string): string {
  return timeFormatter.format(new Date(iso));
}

/** Inbox row timestamp: time for today, "Yesterday" / "Aug 7" otherwise — matches formatDateSeparator's labels minus "Today". */
export function formatListTimestamp(iso: string, now: Date = new Date()): string {
  const label = formatDateSeparator(iso, now);
  return label === 'Today' ? formatBubbleTime(iso) : label;
}

export function isSameDay(isoA: string, isoB: string): boolean {
  return startOfDay(new Date(isoA)).getTime() === startOfDay(new Date(isoB)).getTime();
}
