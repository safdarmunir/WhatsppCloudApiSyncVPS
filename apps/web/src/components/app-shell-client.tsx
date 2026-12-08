'use client';

import * as React from 'react';
import { usePathname, useRouter } from 'next/navigation';
import {
  LayoutDashboard,
  MessageSquare,
  Users,
  FileText,
  UsersRound,
  Settings as SettingsIcon,
  Plug,
  LogOut,
  MessageCircle,
  Megaphone,
  CreditCard,
  Workflow,
  Bot,
  BarChart3,
} from 'lucide-react';
import { AppShell, WorkspaceSwitcher, type WorkspaceOption } from '@cloudvision/ui';
import type { SessionUser } from '@/lib/server-api';
import type { TenantContext } from '@cloudvision/shared';

const NAV_ITEMS = [
  { href: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { href: '/analytics', label: 'Analytics', icon: BarChart3 },
  { href: '/subscription', label: 'Subscription', icon: CreditCard },
  { href: '/inbox', label: 'Inbox', icon: MessageSquare },
  { href: '/contacts', label: 'Contacts', icon: Users },
  { href: '/templates', label: 'Templates', icon: FileText },
  { href: '/campaigns', label: 'Campaigns', icon: Megaphone },
  { href: '/automations', label: 'Automations', icon: Workflow },
  { href: '/ai-agent', label: 'AI Agent', icon: Bot },
  { href: '/team', label: 'Team', icon: UsersRound },
  { href: '/settings/integrations/whatsapp', label: 'WhatsApp Integration', icon: Plug },
  { href: '/settings', label: 'Settings', icon: SettingsIcon },
];

/**
 * What a workspace without an active subscription may navigate to.
 *
 * Everything else is *hidden, not deleted* — the modules still exist and
 * their routes still enforce their own server-side gate (see
 * requireApproved), so hiding here is presentation, never the security
 * boundary. Settings stays because a customer must be able to manage their
 * own account while they wait for payment verification.
 */
const PRE_ACTIVE_NAV_HREFS = new Set(['/dashboard', '/subscription', '/settings']);

const PAGE_TITLES: Record<string, string> = {
  '/dashboard': 'Dashboard',
  '/analytics': 'Analytics',
  '/inbox': 'Inbox',
  '/contacts': 'Contacts',
  '/templates': 'Templates',
  '/campaigns': 'Campaigns',
  '/automations': 'Automations',
  '/ai-agent': 'AI Agent',
  '/team': 'Team',
  '/subscription': 'Subscription',
  '/settings': 'Settings',
};

function pageTitleFor(pathname: string): string {
  if (PAGE_TITLES[pathname]) return PAGE_TITLES[pathname];
  const match = Object.keys(PAGE_TITLES).find((path) => pathname.startsWith(path));
  if (match) return PAGE_TITLES[match] as string;
  if (pathname.startsWith('/settings/integrations/whatsapp')) return 'WhatsApp Integration';
  return 'CloudVision';
}

export interface AppShellClientProps {
  user: SessionUser;
  tenant: TenantContext | null;
  workspaces: WorkspaceOption[];
  /**
   * False until the workspace's subscription is active — the sidebar then
   * shows only the handful of destinations that actually work.
   */
  subscriptionActive: boolean;
  children: React.ReactNode;
}

export function AppShellClient({
  user,
  tenant,
  workspaces,
  subscriptionActive,
  children,
}: AppShellClientProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [switching, setSwitching] = React.useState(false);

  async function handleSelectWorkspace(option: WorkspaceOption) {
    setSwitching(true);
    try {
      await fetch('/api/backend/workspaces/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organizationId: option.organizationId,
          companyId: option.companyId,
        }),
      });
      router.refresh();
    } finally {
      setSwitching(false);
    }
  }

  async function handleLogout() {
    await fetch('/api/backend/auth/logout', { method: 'POST' });
    router.replace('/login');
    router.refresh();
  }

  const navItems = subscriptionActive
    ? NAV_ITEMS
    : NAV_ITEMS.filter((item) => PRE_ACTIVE_NAV_HREFS.has(item.href));

  const current: WorkspaceOption | null = tenant
    ? {
        organizationId: tenant.organizationId,
        organizationName: tenant.organizationName,
        companyId: tenant.companyId,
        companyName: tenant.companyName,
        role: tenant.role,
      }
    : null;

  return (
    <AppShell
      // The inbox is a workspace, not a document: it fills the viewport and
      // scrolls its own panes.
      fullBleed={pathname.startsWith('/inbox')}
      navItems={navItems}
      activePath={pathname}
      pageTitle={pageTitleFor(pathname)}
      brand={
        <div className="flex items-center gap-2 text-slate-900">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-600 text-white">
            <MessageCircle className="h-4 w-4" />
          </div>
          <span className="text-sm font-semibold">CloudVision</span>
        </div>
      }
      workspaceSwitcher={
        <WorkspaceSwitcher
          current={current}
          options={workspaces}
          onSelect={handleSelectWorkspace}
          loading={switching}
        />
      }
      sidebarFooter={
        <div className="space-y-1">
          <div className="flex items-center gap-3 rounded-lg px-3 py-2">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-sm font-medium text-emerald-700">
              {(user.displayName ?? user.email).charAt(0).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium text-slate-900">
                {user.displayName ?? user.email}
              </span>
              <span className="block truncate text-xs text-slate-500">{user.email}</span>
            </span>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900"
          >
            <LogOut className="h-4 w-4" />
            Logout
          </button>
        </div>
      }
    >
      {children}
    </AppShell>
  );
}
