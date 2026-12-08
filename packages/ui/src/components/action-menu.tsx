'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { MoreVertical } from 'lucide-react';
import { cn } from '../lib/cn';

export interface ActionMenuItem {
  key: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  onClick: () => void;
  disabled?: boolean;
  /** Styles the item for a destructive action (e.g. Delete) — red text/icon. */
  destructive?: boolean;
}

export interface ActionMenuProps {
  items: ActionMenuItem[];
  /** Accessible label for the trigger button, e.g. "Actions for {name}". */
  label: string;
}

const VIEWPORT_MARGIN_PX = 8;
const MENU_GAP_PX = 4;

/**
 * Row-level 3-dot action menu. The panel is portaled to document.body and
 * positioned with `position: fixed` from the trigger's own
 * getBoundingClientRect() — NOT rendered as a plain in-flow absolute child
 * (that was the original approach, matching WorkspaceSwitcher's dropdown).
 * A plain absolute child gets clipped whenever an ancestor between it and
 * its containing block sets `overflow: hidden` — the Templates table wraps
 * its rows in exactly such a container (for rounded corners), so the menu
 * rendered almost entirely invisible below the trigger. Portaling escapes
 * that clipping regardless of which container this menu is used inside, so
 * this fix is not specific to the Templates page. Closes on scroll/resize
 * instead of continuously re-tracking the trigger's position, matching the
 * simple, no-external-library dropdown pattern already used by
 * WorkspaceSwitcher and UserMenu.
 */
export function ActionMenu({ items, label }: ActionMenuProps) {
  const [open, setOpen] = React.useState(false);
  const [position, setPosition] = React.useState<{ top: number; right: number } | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    setPosition({
      top: rect.bottom + MENU_GAP_PX,
      right: Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - rect.right),
    });
  }, [open]);

  // Second pass: once the panel has actually rendered (and we know its real
  // width), pull it back onto screen if right-anchoring pushed its left
  // edge past the viewport edge — only possible for a very narrow viewport
  // or a trigger near the left edge.
  React.useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const menuRect = menuRef.current.getBoundingClientRect();
    if (menuRect.left < VIEWPORT_MARGIN_PX) {
      setPosition((prev) =>
        prev
          ? { ...prev, right: Math.max(VIEWPORT_MARGIN_PX, prev.right - (VIEWPORT_MARGIN_PX - menuRect.left)) }
          : prev,
      );
    }
  }, [open, position?.top]);

  React.useEffect(() => {
    if (!open) return;

    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleDismiss() {
      setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') handleDismiss();
    }

    document.addEventListener('mousedown', handleClickOutside);
    // The trigger scrolls with the page (it's a normal table cell) but the
    // portaled panel is viewport-fixed — closing on scroll/resize avoids
    // the panel visibly detaching from its trigger rather than chasing it
    // with a scroll/resize listener that recomputes position every frame.
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('resize', handleDismiss);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (items.length === 0) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <MoreVertical className="h-4 w-4" />
      </button>

      {open && position
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              style={{ position: 'fixed', top: position.top, right: position.right }}
              className="z-50 min-w-40 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            >
              {items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  onClick={() => {
                    setOpen(false);
                    item.onClick();
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted disabled:pointer-events-none disabled:opacity-50',
                    item.destructive ? 'text-red-500 hover:bg-red-500/10' : 'text-foreground',
                  )}
                >
                  {item.icon ? <item.icon className="h-4 w-4" /> : null}
                  {item.label}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
