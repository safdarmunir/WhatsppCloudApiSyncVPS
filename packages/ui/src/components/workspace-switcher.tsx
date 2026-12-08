'use client';

import * as React from 'react';
import { Building2, Check, ChevronsUpDown } from 'lucide-react';
import { cn } from '../lib/cn';

export interface WorkspaceOption {
  organizationId: string;
  organizationName: string;
  companyId: string;
  companyName: string;
  role: string;
}

export interface WorkspaceSwitcherProps {
  current: WorkspaceOption | null;
  options: WorkspaceOption[];
  onSelect: (option: WorkspaceOption) => void;
  loading?: boolean;
}

export function WorkspaceSwitcher({ current, options, onSelect, loading }: WorkspaceSwitcherProps) {
  const [open, setOpen] = React.useState(false);
  const containerRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-100"
      >
        <Building2 className="h-4 w-4 shrink-0 text-slate-400" />
        <span className="min-w-0 flex-1">
          {loading ? (
            <span className="text-slate-400">Loading workspaces…</span>
          ) : current ? (
            <>
              <span className="block truncate font-medium text-slate-900">{current.companyName}</span>
              <span className="block truncate text-xs text-slate-500">
                {current.organizationName}
              </span>
            </>
          ) : (
            <span className="text-slate-400">Select a workspace</span>
          )}
        </span>
        <ChevronsUpDown className="h-4 w-4 shrink-0 text-slate-400" />
      </button>

      {open && (
        <div className="absolute left-0 right-0 z-50 mt-1 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
          {options.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">No workspaces available.</p>
          ) : (
            options.map((option) => {
              const isActive = current?.companyId === option.companyId;
              return (
                <button
                  key={option.companyId}
                  type="button"
                  onClick={() => {
                    onSelect(option);
                    setOpen(false);
                  }}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted',
                    isActive && 'bg-muted',
                  )}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-foreground">
                      {option.companyName}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {option.organizationName}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                      {option.role.replace(/_/g, ' ')}
                    </span>
                    {isActive && <Check className="h-4 w-4 text-primary" />}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
