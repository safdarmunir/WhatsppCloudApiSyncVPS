'use client';

import * as React from 'react';
import { LogOut } from 'lucide-react';

export interface UserMenuProps {
  displayName: string | null;
  email: string;
  onLogout: () => void;
  dark?: boolean;
}

export function UserMenu({ displayName, email, onLogout, dark = false }: UserMenuProps) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const initial = (displayName ?? email).charAt(0).toUpperCase();

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className={
          dark
            ? 'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-white/10'
            : 'flex items-center gap-2 rounded-md px-1 py-1 hover:bg-muted/70'
        }
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-medium text-primary">
          {initial}
        </span>
        <span className="min-w-0 flex-1 text-left">
          <span
            className={cn(
              'block truncate text-sm font-medium',
              dark ? 'text-white' : 'text-foreground',
            )}
          >
            {displayName ?? email}
          </span>
          <span
            className={cn(
              'block truncate text-xs',
              dark ? 'text-white/50' : 'text-muted-foreground',
            )}
          >
            {email}
          </span>
        </span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-50 mb-1 min-w-56 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
          <div className="px-3 py-2">
            <p className="truncate text-sm font-medium">{displayName ?? 'User'}</p>
            <p className="truncate text-xs text-muted-foreground">{email}</p>
          </div>
          <div className="my-1 border-t border-border" />
          <button
            type="button"
            onClick={onLogout}
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted"
          >
            <LogOut className="h-4 w-4" /> Sign out
          </button>
        </div>
      )}
    </div>
  );
}

function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}
