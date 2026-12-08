export const colors = {
  background: '#0B1220',
  surface: '#131C2E',
  surfaceAlt: '#1B2740',
  border: '#26314A',
  primary: '#1F6FEB',
  primaryText: '#FFFFFF',
  text: '#E6EDF7',
  textMuted: '#94A3B8',
  success: '#2EA043',
  warning: '#D29922',
  danger: '#F85149',
  info: '#58A6FF',

  // WhatsApp-inspired chat surface — used only by the inbox/chat screens.
  chatBackground: '#0A1014',
  bubbleOutbound: '#005C4B',
  bubbleInbound: '#1F2C34',
  bubbleOutboundText: '#E9EDEF',
  bubbleInboundText: '#E9EDEF',
  bubbleTimestamp: 'rgba(233,237,239,0.55)',
  tickRead: '#53BDEB',
  dateSeparatorBg: 'rgba(255,255,255,0.06)',
  composerBg: '#1F2C34',
  composerInputBg: '#2A3942',
  fabGreen: '#00A884',
  chatWallpaperGlyph: '#FFFFFF',
} as const;

/** Deterministic avatar background palette, picked by hashing a contact's name/id. */
export const avatarPalette: readonly string[] = [
  '#F15C6D',
  '#F0932B',
  '#EAB308',
  '#2EA043',
  '#12B886',
  '#1F6FEB',
  '#6C5CE7',
  '#D6336C',
] as const;

export const statusColors: Record<string, string> = {
  // Conversation / campaign / template statuses share enough vocabulary
  // (OPEN, RUNNING, APPROVED, CONNECTED...) that one lookup table covers all
  // of the StatusBadge usages across screens.
  OPEN: colors.info,
  CLOSED: colors.textMuted,
  DRAFT: colors.textMuted,
  SUBMITTING: colors.warning,
  APPROVED: colors.success,
  PENDING: colors.warning,
  PENDING_APPROVAL: colors.warning,
  REJECTED: colors.danger,
  PAUSED: colors.warning,
  DISABLED: colors.textMuted,
  ERROR: colors.danger,
  UNKNOWN: colors.textMuted,
  SCHEDULED: colors.info,
  QUEUED: colors.info,
  RUNNING: colors.info,
  COMPLETED: colors.success,
  FAILED: colors.danger,
  CANCELLED: colors.textMuted,
  NOT_CONNECTED: colors.textMuted,
  VERIFYING: colors.warning,
  CONNECTED: colors.success,
  DEGRADED: colors.warning,
  TOKEN_EXPIRED: colors.danger,
  SUBSCRIPTION_FAILED: colors.danger,
  DISCONNECTED: colors.textMuted,
  // WorkspaceSubscriptionSummary/OnboardingStatus's SubscriptionStatus enum
  // (see packages/shared/src/billing.ts) — TRIALING is legacy/unused but
  // kept for type-fidelity there, so it's mapped here too.
  TRIALING: colors.info,
  ACTIVE: colors.success,
  PAST_DUE: colors.warning,
  SUSPENDED: colors.danger,
};
