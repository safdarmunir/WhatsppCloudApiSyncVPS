import * as React from 'react';

/**
 * The messaging surface behind the thread.
 *
 * An original CloudVision pattern: a few abstract communication marks —
 * speech bubbles, a check, a spark — tiled small, hairline-thin and at very
 * low opacity in the brand hue. It should read as paper texture, never as
 * drawings competing with the messages: at this size and weight the motifs
 * are barely resolvable, which is the point.
 *
 * Drawn as an inline SVG data URI: no external asset, no network request,
 * and nothing copied from another product.
 */
const PATTERN = `
<svg xmlns="http://www.w3.org/2000/svg" width="84" height="84" viewBox="0 0 84 84">
  <g fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round">
    <path d="M10 14h15a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-8l-4 4v-4h-3a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3z"/>
    <path d="M52 50h17a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-4 4v-4h-4a2 2 0 0 1-2-2V52a2 2 0 0 1 2-2z"/>
    <path d="M12 58l4 4 7-7"/>
    <path d="M60 16l2-5 5-2-5-2-2-5-2 5-5 2 5 2z"/>
  </g>
</svg>`;

const DATA_URI = `url("data:image/svg+xml,${encodeURIComponent(PATTERN.replace(/\s+/g, ' ').trim())}")`;

export function ChatWallpaper({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-muted/30">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 text-primary opacity-[0.028] dark:opacity-[0.05]"
        style={{ backgroundImage: DATA_URI, backgroundSize: '84px 84px' }}
      />
      {children}
    </div>
  );
}
