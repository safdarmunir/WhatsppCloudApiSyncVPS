'use client';

import * as React from 'react';
import Link from 'next/link';
import { X } from 'lucide-react';
import { cn } from '../lib/cn';

export interface SidebarNavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: React.ReactNode;
  /** Rendered as an indented sub-list directly under this item — see the Campaigns nav group. */
  children?: SidebarNavItem[];
}

export interface SidebarProps {
  navItems: SidebarNavItem[];
  activePath: string;
  open?: boolean;
  onClose?: () => void;
  brand?: React.ReactNode;
  workspaceSwitcher?: React.ReactNode;
  footer?: React.ReactNode;
}

/** Always a white/light surface, independent of the app's light/dark theme —
 * a fixed brand element per the CloudVision dashboard design. */
export function Sidebar({
  navItems,
  activePath,
  open = false,
  onClose,
  brand,
  workspaceSwitcher,
  footer,
}: SidebarProps) {
  return (
    <>
      <button
        type="button"
        aria-label="Close menu"
        onClick={onClose}
        className={cn(
          'fixed inset-0 z-30 bg-black/60 backdrop-blur-sm transition-opacity lg:hidden',
          open ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
        )}
      />
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex h-full w-64 flex-col border-r border-slate-200 bg-white',
          'transition-transform duration-200 ease-out will-change-transform',
          open ? 'translate-x-0' : '-translate-x-full',
          'lg:static lg:z-0 lg:w-60 lg:translate-x-0 lg:transition-none',
        )}
        aria-label="Primary"
      >
        <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-slate-100 px-4">
          {brand}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="flex h-9 w-9 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {workspaceSwitcher ? (
          <div className="border-b border-slate-100 p-3">{workspaceSwitcher}</div>
        ) : null}

        <nav className="flex-1 overflow-y-auto px-3 py-4">
          <ul className="flex flex-col gap-1">
            {navItems.map((item) => (
              <SidebarNavRow key={item.href} item={item} activePath={activePath} />
            ))}
          </ul>
        </nav>

        {footer ? <div className="shrink-0 border-t border-slate-100 p-3">{footer}</div> : null}
      </aside>
    </>
  );
}

function isNavItemActive(href: string, activePath: string): boolean {
  return activePath === href || (href !== '/dashboard' && activePath.startsWith(href));
}

function SidebarNavRow({ item, activePath }: { item: SidebarNavItem; activePath: string }) {
  const isActive = isNavItemActive(item.href, activePath);
  return (
    <li>
      <Link
        href={item.href}
        className={cn(
          'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors lg:py-2',
          isActive
            ? 'bg-emerald-50 text-emerald-700'
            : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
        )}
      >
        <item.icon className={cn('h-4 w-4', isActive ? 'text-emerald-600' : 'text-slate-400')} />
        <span className="flex-1">{item.label}</span>
        {item.badge}
      </Link>
      {item.children && item.children.length > 0 ? (
        <ul className="mt-1 flex flex-col gap-1 border-l border-slate-100 pl-4">
          {item.children.map((child) => {
            const childActive = isNavItemActive(child.href, activePath);
            return (
              <li key={child.href}>
                <Link
                  href={child.href}
                  className={cn(
                    'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                    childActive
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
                  )}
                >
                  <child.icon
                    className={cn('h-3.5 w-3.5', childActive ? 'text-emerald-600' : 'text-slate-400')}
                  />
                  <span className="flex-1">{child.label}</span>
                  {child.badge}
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}
