'use client';

import * as React from 'react';
import { cn } from '../lib/cn';
import { Sidebar, type SidebarNavItem } from './sidebar';
import { Header } from './header';

export interface AppShellProps {
  navItems: SidebarNavItem[];
  activePath: string;
  brand: React.ReactNode;
  workspaceSwitcher: React.ReactNode;
  sidebarFooter: React.ReactNode;
  pageTitle: string;
  headerActions?: React.ReactNode;
  /**
   * Lets a workspace-style page (the team inbox) own the whole area below the
   * header: no page padding and no page-level scrollbar, so its own panes
   * scroll independently. Ordinary document pages leave this off.
   */
  fullBleed?: boolean;
  children: React.ReactNode;
}

export function AppShell({
  navItems,
  activePath,
  brand,
  workspaceSwitcher,
  sidebarFooter,
  pageTitle,
  headerActions,
  fullBleed = false,
  children,
}: AppShellProps) {
  const [sidebarOpen, setSidebarOpen] = React.useState(false);

  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      <Sidebar
        navItems={navItems}
        activePath={activePath}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        brand={brand}
        workspaceSwitcher={workspaceSwitcher}
        footer={sidebarFooter}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Header
          title={pageTitle}
          onOpenSidebar={() => setSidebarOpen(true)}
          actions={headerActions}
        />
        <main className={cn('min-h-0 flex-1', fullBleed ? 'overflow-hidden' : 'overflow-y-auto p-4 lg:p-6')}>
          {children}
        </main>
      </div>
    </div>
  );
}
