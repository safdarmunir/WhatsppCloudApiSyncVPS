import { type MembershipRole, roleAtLeast } from './roles';

export const PERMISSIONS = {
  WORKSPACE_SWITCH: 'workspace:switch',
  WHATSAPP_VIEW_CONNECTION: 'whatsapp:view_connection',
  WHATSAPP_MANUAL_SETUP: 'whatsapp:manual_setup',
  WHATSAPP_EMBEDDED_SIGNUP: 'whatsapp:embedded_signup',
  TEAM_VIEW: 'team:view',
  TEAM_MANAGE: 'team:manage',
  TEMPLATES_VIEW: 'templates:view',
  TEMPLATES_SYNC: 'templates:sync',
  TEMPLATES_MANAGE: 'templates:manage',
  MESSAGES_SEND: 'messages:send',
  INBOX_VIEW: 'inbox:view',
  INBOX_REPLY: 'inbox:reply',
  CONTACTS_VIEW: 'contacts:view',
  CONTACTS_MANAGE: 'contacts:manage',
  INBOX_ARCHIVE: 'inbox:archive',
  INBOX_DELETE: 'inbox:delete',
  INBOX_ASSIGN: 'inbox:assign',
  /// Everyday CRM work on a conversation: notes, tag assignment, status, priority.
  INBOX_CRM: 'inbox:crm',
  /// Managing the workspace's own tag and saved-reply definitions.
  INBOX_SETTINGS: 'inbox:settings',
  BILLING_VIEW: 'billing:view',
  BILLING_MANAGE: 'billing:manage',
  CAMPAIGNS_VIEW: 'campaigns:view',
  CAMPAIGNS_MANAGE: 'campaigns:manage',
  WEBHOOKS_MANAGE: 'webhooks:manage',
  API_KEYS_MANAGE: 'api_keys:manage',
  AUTOMATIONS_VIEW: 'automations:view',
  AUTOMATIONS_MANAGE: 'automations:manage',
  AI_AGENT_VIEW: 'ai_agent:view',
  AI_AGENT_MANAGE: 'ai_agent:manage',
  ANALYTICS_VIEW: 'analytics:view',
  ANALYTICS_EXPORT: 'analytics:export',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

/** Minimum role rank required to hold each permission, absent any override. */
export const PERMISSION_MINIMUM_ROLE: Record<Permission, MembershipRole> = {
  [PERMISSIONS.WORKSPACE_SWITCH]: 'VIEWER',
  [PERMISSIONS.WHATSAPP_VIEW_CONNECTION]: 'VIEWER',
  [PERMISSIONS.WHATSAPP_MANUAL_SETUP]: 'COMPANY_ADMIN',
  [PERMISSIONS.WHATSAPP_EMBEDDED_SIGNUP]: 'COMPANY_ADMIN',
  [PERMISSIONS.TEAM_VIEW]: 'VIEWER',
  [PERMISSIONS.TEAM_MANAGE]: 'COMPANY_ADMIN',
  [PERMISSIONS.TEMPLATES_VIEW]: 'VIEWER',
  // Syncing pulls the live template list from Meta and writes it into the
  // tenant database — an administrative, credential-touching action.
  [PERMISSIONS.TEMPLATES_SYNC]: 'COMPANY_ADMIN',
  // Creating/submitting/duplicating/deleting templates — "Owner/Admin can
  // create and submit templates", same tier as TEMPLATES_SYNC since
  // submission also calls Meta on the workspace's behalf.
  [PERMISSIONS.TEMPLATES_MANAGE]: 'COMPANY_ADMIN',
  // Matches this platform's role model: agents handle operational
  // messaging (see docs/AUDIT_AND_BUILD_PLAN.md role hierarchy).
  [PERMISSIONS.MESSAGES_SEND]: 'AGENT',
  [PERMISSIONS.INBOX_VIEW]: 'VIEWER',
  [PERMISSIONS.INBOX_REPLY]: 'AGENT',
  [PERMISSIONS.CONTACTS_VIEW]: 'VIEWER',
  // Agents start new conversations from a fresh number, so they need to be
  // able to create the contact record that anchors it.
  [PERMISSIONS.CONTACTS_MANAGE]: 'AGENT',
  // Archiving is the safe, reversible, everyday tidy-up action — same tier
  // as replying.
  [PERMISSIONS.INBOX_ARCHIVE]: 'AGENT',
  // Permanent deletion is irreversible and destroys message history —
  // restricted to Company Admins and above ("Owner/Admin").
  [PERMISSIONS.INBOX_DELETE]: 'COMPANY_ADMIN',
  // Assigning/reassigning/unassigning a conversation to a teammate — same
  // tier as replying/archiving (the everyday queue-management actions an
  // agent needs), distinct from INBOX_REPLY so a workspace can later
  // DENY-override just this action for a specific member without touching
  // their ability to reply.
  [PERMISSIONS.INBOX_ASSIGN]: 'AGENT',
  // Notes, tags, status and priority are the everyday queue work an agent
  // does alongside replying — never customer-visible and never billable.
  [PERMISSIONS.INBOX_CRM]: 'AGENT',
  // Creating the workspace's tag vocabulary and canned replies shapes what
  // every agent sees, so it sits with the other administrative settings.
  [PERMISSIONS.INBOX_SETTINGS]: 'COMPANY_ADMIN',
  // Reading the workspace's plan, subscription state and its own payment
  // history — the lowest tier, like every other *_VIEW permission. Every
  // member's dashboard shows whether the workspace is active or still
  // awaiting payment verification, so this must not require an admin role.
  // It grants no ability to pay, change a plan, or see another workspace.
  [PERMISSIONS.BILLING_VIEW]: 'VIEWER',
  // Plan selection during onboarding, any later plan change, and submitting
  // manual payment proof — the same tier as other workspace-administrative
  // actions. Approving a payment is not here at all: that is SUPER_ADMIN
  // only and lives outside the workspace permission model entirely.
  [PERMISSIONS.BILLING_MANAGE]: 'COMPANY_ADMIN',
  // "Member may view reports only unless explicitly granted" — the lowest
  // tier, same as every other *_VIEW permission. A PermissionOverride ALLOW
  // grants CAMPAIGNS_MANAGE to a specific member without a role change.
  [PERMISSIONS.CAMPAIGNS_VIEW]: 'VIEWER',
  // "Owner and Admin can create and send campaigns."
  [PERMISSIONS.CAMPAIGNS_MANAGE]: 'COMPANY_ADMIN',
  // Outbound webhooks send every message's content to an external URL and
  // hold a signing secret — an administrative, credential-like capability.
  // Covers viewing and retrying deliveries too, since their payloads carry
  // message content.
  [PERMISSIONS.WEBHOOKS_MANAGE]: 'COMPANY_ADMIN',
  // API keys act for the whole workspace without a user session — the same
  // administrative tier as webhooks and team management.
  [PERMISSIONS.API_KEYS_MANAGE]: 'COMPANY_ADMIN',
  // Reading automations and their run history — the lowest tier, like every
  // other *_VIEW permission.
  [PERMISSIONS.AUTOMATIONS_VIEW]: 'VIEWER',
  // Publishing an automation makes the workspace send WhatsApp messages
  // without a human in the loop, and spends the same outbound allowance as a
  // campaign — the same administrative tier as CAMPAIGNS_MANAGE.
  [PERMISSIONS.AUTOMATIONS_MANAGE]: 'COMPANY_ADMIN',
  // Reading the agent, its knowledge and its history — the lowest tier, like
  // every other *_VIEW permission.
  [PERMISSIONS.AI_AGENT_VIEW]: 'VIEWER',
  // Connecting a provider spends the workspace's own AI credit, and
  // activating the agent lets it message customers unattended — the same
  // administrative tier as API keys and webhooks.
  [PERMISSIONS.AI_AGENT_MANAGE]: 'COMPANY_ADMIN',
  // Workspace-wide aggregates, including the per-agent table. Agents already
  // see every conversation in the Inbox, so the team view is no wider than
  // what they can read today; viewers are left out because the agent table
  // is about the people who answer customers.
  [PERMISSIONS.ANALYTICS_VIEW]: 'AGENT',
  // A CSV leaves the platform and can be forwarded anywhere — the same
  // administrative tier as API keys and webhooks.
  [PERMISSIONS.ANALYTICS_EXPORT]: 'COMPANY_ADMIN',
};

export type PermissionEffect = 'ALLOW' | 'DENY';

export interface PermissionOverride {
  permission: string;
  effect: PermissionEffect;
}

/**
 * Resolves whether a role holds a permission. An explicit DENY override
 * always wins (defense in depth for a single membership that must be
 * temporarily restricted below its role's default). An explicit ALLOW
 * override can grant a permission the role would not otherwise have.
 */
export function hasPermission(
  role: MembershipRole | null | undefined,
  permission: Permission,
  overrides: readonly PermissionOverride[] = [],
): boolean {
  const override = overrides.find((entry) => entry.permission === permission);
  if (override?.effect === 'DENY') return false;
  if (override?.effect === 'ALLOW') return true;
  return roleAtLeast(role, PERMISSION_MINIMUM_ROLE[permission]);
}
