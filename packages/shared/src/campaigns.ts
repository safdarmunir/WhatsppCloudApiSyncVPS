/**
 * EMAIL is retained only for type-fidelity with pre-existing Campaign rows
 * from before Email campaigns were removed (WhatsApp-only platform) — no
 * code path ever creates a new EMAIL campaign again. See
 * CampaignsService.assertWhatsAppChannel.
 */
export const CAMPAIGN_CHANNELS = ['WHATSAPP', 'EMAIL'] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

export const CAMPAIGN_STATUSES = [
  'DRAFT',
  'SCHEDULED',
  'QUEUED',
  'RUNNING',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/**
 * Union of both channels' recipient states — READ is WhatsApp-only;
 * OPENED/CLICKED/BOUNCED/UNSUBSCRIBED are Email-only and, since Email
 * campaigns were removed, only ever appear on pre-existing rows. See
 * CampaignDispatchService and WebhooksService.processStatusUpdate.
 */
export const CAMPAIGN_RECIPIENT_STATUSES = [
  'QUEUED',
  /**
   * Atomically claimed by exactly one dispatch worker and handed to Meta.
   * Transient: a tick always leaves the row in SENT or FAILED, and an
   * abandoned claim (worker crash) becomes re-claimable once its lease
   * expires. Must stay byte-identical to the CampaignRecipientStatus enum in
   * packages/database/prisma/schema.prisma.
   */
  'SENDING',
  'SENT',
  'DELIVERED',
  'READ',
  'OPENED',
  'CLICKED',
  'BOUNCED',
  'FAILED',
  'UNSUBSCRIBED',
] as const;
export type CampaignRecipientStatus = (typeof CAMPAIGN_RECIPIENT_STATUSES)[number];

/** @deprecated Email campaigns were removed — kept only for type-fidelity with the EmailSender table's still-existing rows. */
export const EMAIL_ENCRYPTION_MODES = ['NONE', 'SSL', 'STARTTLS'] as const;
/** @deprecated See EMAIL_ENCRYPTION_MODES. */
export type EmailEncryptionMode = (typeof EMAIL_ENCRYPTION_MODES)[number];

/** @deprecated Email campaigns were removed — kept only for type-fidelity with the EmailSender table's still-existing rows. */
export const EMAIL_SENDER_STATUSES = ['UNVERIFIED', 'VERIFIED', 'ERROR'] as const;
/** @deprecated See EMAIL_SENDER_STATUSES. */
export type EmailSenderStatus = (typeof EMAIL_SENDER_STATUSES)[number];

export const SUPPRESSION_REASONS = ['UNSUBSCRIBED', 'BOUNCED', 'MANUAL'] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const CONTACT_VARIABLE_FIELDS = ['name', 'waId', 'email', 'companyName', 'city'] as const;
export type ContactVariableField = (typeof CONTACT_VARIABLE_FIELDS)[number];

/** One resolved value for a single template variable slot. */
export interface WhatsAppVariableSource {
  type: 'contact_field' | 'static';
  /** Required when type is 'contact_field'. */
  field?: ContactVariableField;
  /** Required when type is 'static'. */
  value?: string;
}

/** Per-component contact-field -> template-variable mapping, stored as Campaign.variableMapping. */
export interface WhatsAppVariableMapping {
  header?: WhatsAppVariableSource;
  body?: WhatsAppVariableSource[];
  buttons?: Array<{ index: number; source: WhatsAppVariableSource }>;
}

/** One row on the /campaigns list page. */
export interface CampaignSummary {
  id: string;
  channel: CampaignChannel;
  name: string;
  status: CampaignStatus;
  groupId: string;
  groupName: string;
  totalRecipients: number;
  eligibleRecipients: number;
  createdAt: string;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

/**
 * Full detail — WhatsApp-only going forward. The `emailSenderId`..`testRecipientEmail`
 * fields are read-only remnants of the removed Email campaign feature, kept
 * so a pre-existing EMAIL campaign's detail page can still display them;
 * nothing ever writes them again (see CampaignsService.assertWhatsAppChannel).
 */
export interface CampaignDetail extends CampaignSummary {
  connectionId: string | null;
  templateId: string | null;
  templateName: string | null;
  templateLanguage: string | null;
  headerMediaUrl: string | null;
  variableMapping: WhatsAppVariableMapping | null;
  testPhoneNumber: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  emailSenderId: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  fromName: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  fromEmail: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  replyTo: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  subject: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  previewText: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  htmlContent: string | null;
  /** @deprecated Email campaigns were removed — legacy read-only field. */
  testRecipientEmail: string | null;
  sendRatePerMinute: number | null;
  createdByUserId: string | null;
  pausedAt: string | null;
  cancelledAt: string | null;
  updatedAt: string;
}

export interface CampaignListResult {
  campaigns: CampaignSummary[];
  total: number;
  page: number;
  pageSize: number;
}

/** One contact shown in the audience preview's sample lists — see CampaignAudienceService.preview. */
export interface CampaignAudienceSampleContact {
  id: string;
  displayName: string | null;
  /** waId or email depending on channel — null only when the contact has no email (Email channel). */
  destination: string | null;
  excluded: boolean;
  /** Always null when excluded is false. */
  exclusionReason: string | null;
}

/** Preview-step / send-time recipient counts — see CampaignAudienceService. */
export interface CampaignAudiencePreview {
  groupId: string;
  groupName: string;
  totalContacts: number;
  eligibleRecipients: number;
  excludedRecipients: number;
  /** Bounded sample (see CampaignAudienceService.SAMPLE_SIZE) — not the full audience. */
  sampleEligible: CampaignAudienceSampleContact[];
  sampleExcluded: CampaignAudienceSampleContact[];
}

/**
 * One campaign a given contact was targeted by — the contact-scoped
 * counterpart to CampaignRecipientRow (which is campaign-scoped). Powers the
 * Contact Profile's Campaign History panel. Same underlying CampaignRecipient
 * row, just joined the other direction (by contactId instead of campaignId).
 */
export interface ContactCampaignHistoryItem {
  campaignId: string;
  campaignName: string;
  campaignStatus: CampaignStatus;
  recipientStatus: CampaignRecipientStatus;
  destination: string;
  failureReason: string | null;
  queuedAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
}

export interface ContactCampaignHistoryResult {
  items: ContactCampaignHistoryItem[];
  total: number;
}

export interface CampaignRecipientRow {
  id: string;
  contactId: string;
  contactName: string | null;
  destination: string;
  status: CampaignRecipientStatus;
  metaMessageId: string | null;
  failureReason: string | null;
  queuedAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  openedAt: string | null;
  clickedAt: string | null;
  bouncedAt: string | null;
  failedAt: string | null;
  unsubscribedAt: string | null;
}

export interface CampaignReport {
  campaignId: string;
  campaignName: string;
  channel: CampaignChannel;
  status: CampaignStatus;
  totalRecipients: number;
  eligibleRecipients: number;
  /** Contacts in the target group never eligible for this channel — opted out, or (Email) no address on file. Not a CampaignRecipient row. */
  excludedRecipients: number;
  counts: Partial<Record<CampaignRecipientStatus, number>>;
  recipients: {
    items: CampaignRecipientRow[];
    total: number;
    page: number;
    pageSize: number;
  };
}

export interface CampaignSettingsSummary {
  defaultConnectionId: string | null;
  defaultTestPhoneNumber: string | null;
  defaultWhatsappSendRatePerMinute: number;
  retryFailedMessages: boolean;
  maxRetryAttempts: number;
  maxRecipientsPerCampaign: number | null;
  dailySendLimit: number | null;
  monthlySendLimit: number | null;
  defaultGroupId: string | null;
  defaultScheduleTimezone: string;
  defaultCampaignNamingFormat: string | null;
  updatedAt: string | null;
}

/**
 * Deliberately minimal — never content, recipient destinations, or template
 * variable values. See SuperAdminGuard's "never gains workspace message
 * access" invariant and AdminWorkspaceRow's identical convention.
 */
export interface AdminCampaignRow {
  id: string;
  workspaceName: string;
  channel: CampaignChannel;
  status: CampaignStatus;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  createdAt: string;
}

export interface AdminCampaignListResult {
  campaigns: AdminCampaignRow[];
  total: number;
  page: number;
  pageSize: number;
}
