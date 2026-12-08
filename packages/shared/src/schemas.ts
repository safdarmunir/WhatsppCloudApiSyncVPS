import { z } from 'zod';
import { SUBSCRIPTION_STATUSES } from './billing';
import { BILLING_CYCLES, PAYMENT_METHODS, PAYMENT_SUBMISSION_STATUSES } from './billing-payments';
import { QUOTA_ALLOWANCE_SCOPES } from './outbound-message-quota';
import { CAMPAIGN_CHANNELS, CAMPAIGN_STATUSES, CONTACT_VARIABLE_FIELDS } from './campaigns';
import { CONVERSATION_ASSIGNMENT_FILTERS, TEMPLATE_CATEGORIES, type TemplateButtonType } from './messaging';
import {
  CONVERSATION_AI_FILTERS,
  CONVERSATION_PAGE_SIZE,
  CONVERSATION_PRIORITIES,
  CONVERSATION_VIEWS,
} from './team-inbox';
import { MEMBERSHIP_ROLES } from './roles';

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  password: z.string().min(1).max(512),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const workspaceSelectSchema = z.object({
  organizationId: z.string().uuid(),
  companyId: z.string().uuid(),
});
export type WorkspaceSelectInput = z.infer<typeof workspaceSelectSchema>;

/**
 * Public signup. Creates User + Organization + Company + Owner membership
 * atomically (see AuthService.signup) — no partial account is ever left
 * behind if any step fails. Password strength here is intentionally the
 * same floor as login's own hashing scheme requires nothing extra; this is
 * the one place a *minimum* length is enforced going in.
 */
/**
 * Signup asks for four things only: name, email, mobile, password.
 *
 * `businessName` and `country` stay in the schema but are optional — older
 * clients (and the admin tooling) may still send them, and AuthService fills
 * a sensible workspace name when they are absent. Nothing else about account
 * creation moved.
 */
export const signupSchema = z
  .object({
    fullName: z.string().trim().min(1, 'Full name is required.').max(160),
    mobileNumber: z
      .string()
      .trim()
      .min(6, 'Mobile number is required.')
      .max(40)
      .regex(/^[+0-9()\-\s]+$/, 'Enter a valid mobile number.'),
    businessName: z.string().trim().max(160).optional(),
    country: z.string().trim().max(80).optional(),
    email: z.string().trim().toLowerCase().email().max(320),
    password: z.string().min(8, 'Password must be at least 8 characters.').max(512),
    confirmPassword: z.string().min(1, 'Please confirm your password.').max(512),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });
export type SignupInput = z.infer<typeof signupSchema>;

/**
 * Manual payment proof. The receipt file itself arrives as multipart and is
 * validated separately (see RECEIPT_ALLOWED_MIME_TYPES / RECEIPT_MAX_BYTES);
 * this covers the text fields that travel alongside it.
 *
 * `amount` is echoed by the client for display/confirmation only — the API
 * recomputes it from the Plan row, so a tampered amount can never change
 * what is recorded.
 */
export const submitPaymentProofSchema = z.object({
  planCode: z.string().trim().min(1, 'Select a plan before submitting payment.').max(60),
  billingCycle: z.enum(BILLING_CYCLES).default('MONTHLY'),
  method: z.enum(PAYMENT_METHODS, {
    errorMap: () => ({ message: 'Select how you sent the payment.' }),
  }),
  referenceId: z
    .string({ required_error: 'Enter the transaction / reference ID from your payment.' })
    .trim()
    .min(4, 'Enter the transaction / reference ID from your payment.')
    .max(120),
  note: z.string().trim().max(1000).optional(),
});
export type SubmitPaymentProofInput = z.infer<typeof submitPaymentProofSchema>;

/** SUPER_ADMIN grant of extra outbound-message capacity. */
export const grantOutboundAllowanceSchema = z.object({
  additionalMessages: z.coerce
    .number({ invalid_type_error: 'Enter how many extra messages to grant.' })
    .int('Extra messages must be a whole number.')
    .positive('Extra messages must be greater than zero.')
    .max(10_000_000, 'That is larger than any realistic monthly allowance.'),
  reason: z
    .string({ required_error: 'A reason is required for the audit record.' })
    .trim()
    .min(5, 'A reason is required for the audit record.')
    .max(1000),
  /** CURRENT_MONTH applies to this UTC month only; PERSISTENT until revoked. */
  scope: z.enum(QUOTA_ALLOWANCE_SCOPES).default('CURRENT_MONTH'),
});
export type GrantOutboundAllowanceInput = z.infer<typeof grantOutboundAllowanceSchema>;

export const revokeOutboundAllowanceSchema = z.object({
  reason: z.string().trim().max(1000).optional(),
});
export type RevokeOutboundAllowanceInput = z.infer<typeof revokeOutboundAllowanceSchema>;

export const adminPaymentsQuerySchema = z.object({
  status: z.enum(PAYMENT_SUBMISSION_STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type AdminPaymentsQuery = z.infer<typeof adminPaymentsQuerySchema>;

export const rejectPaymentSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, 'A rejection reason is required so the customer knows what to fix.')
    .max(1000),
});
export type RejectPaymentInput = z.infer<typeof rejectPaymentSchema>;

export const planSelectSchema = z.object({
  planCode: z.string().trim().min(1, 'A plan is required.').max(60),
  billingCycle: z.enum(['monthly', 'yearly']).optional().default('monthly'),
});
export type PlanSelectInput = z.infer<typeof planSelectSchema>;

export const adminWorkspacesQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  status: z.enum(SUBSCRIPTION_STATUSES).optional(),
  /** exclude (default) hides archived workspaces; only shows just the archived ones. */
  archived: z.enum(['exclude', 'only']).default('exclude'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type AdminWorkspacesQuery = z.infer<typeof adminWorkspacesQuerySchema>;

export const adminCampaignsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type AdminCampaignsQuery = z.infer<typeof adminCampaignsQuerySchema>;

export const adminPlanActionSchema = z.object({
  planCode: z.string().trim().min(1, 'A plan is required.').max(60),
});
export type AdminPlanActionInput = z.infer<typeof adminPlanActionSchema>;

/** Rejecting a pending application always requires a customer-visible reason. */
export const adminRejectSchema = z.object({
  reason: z.string().trim().min(1, 'A rejection reason is required.').max(1000),
});
export type AdminRejectInput = z.infer<typeof adminRejectSchema>;

/**
 * Advanced manual WhatsApp setup. `accessToken` is a WhatsApp Cloud API
 * permanent user/system-user access token; `webhookVerifyToken` is the
 * shared secret Meta echoes back on webhook GET verification.
 */
export const manualWhatsAppSetupSchema = z.object({
  phoneNumberId: z.string().trim().min(1, 'Phone Number ID is required.').max(80),
  wabaId: z.string().trim().min(1, 'WhatsApp Business Account ID is required.').max(80),
  accessToken: z
    .string()
    .trim()
    .min(20, 'Access token looks too short to be a valid permanent token.')
    .max(4096),
  webhookVerifyToken: z
    .string()
    .trim()
    .min(8, 'Webhook verify token must be at least 8 characters.')
    .max(200),
  twoStepVerificationPin: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'PIN must be exactly 6 digits.')
    .optional(),
});
export type ManualWhatsAppSetupInput = z.infer<typeof manualWhatsAppSetupSchema>;

/**
 * What the browser posts back after Facebook Login for Business completes.
 * `code` is the one-time authorization code from the FB.login callback;
 * `wabaId`/`phoneNumberId` come from the WhatsApp Embedded Signup
 * `WA_EMBEDDED_SIGNUP` "FINISH" postMessage event. The backend never trusts
 * these ids on their own — it independently confirms them against Meta
 * using the token it exchanges server-side for `code` before storing
 * anything (see WhatsAppConnectionService.completeEmbeddedSignup).
 */
export const embeddedSignupCallbackSchema = z.object({
  code: z.string().trim().min(1, 'Missing authorization code from Meta.').max(2048),
  wabaId: z.string().trim().min(1, 'Missing WhatsApp Business Account ID from Meta.').max(80),
  phoneNumberId: z.string().trim().min(1, 'Missing phone number ID from Meta.').max(80),
  businessId: z.string().trim().min(1).max(80).optional(),
});
export type EmbeddedSignupCallbackInput = z.infer<typeof embeddedSignupCallbackSchema>;

/**
 * What the browser posts back after the Meta-hosted (zero-JS-SDK) Embedded
 * Signup link completes. This flow never issues a per-customer OAuth
 * `code` — `wabaId` (required) and, when present, `phoneNumberId`/
 * `businessId` come from the `WA_EMBEDDED_SIGNUP` "FINISH" postMessage the
 * hosted popup sends back to the window that opened it. `code` is accepted
 * defensively in case a given rollout does include one (Meta's postMessage
 * payload shape for this flow is not fully consistent across variants) — if
 * present, the backend reuses the exact same code-exchange path as the
 * JS-SDK flow; if absent, it falls back to the platform's own system-user
 * token (see WhatsAppConnectionService.completeHostedEmbeddedSignup). The
 * backend never trusts any of these ids on their own — it independently
 * confirms WABA access with Meta before storing anything.
 */
export const hostedEmbeddedSignupCallbackSchema = z.object({
  wabaId: z.string().trim().min(1, 'Missing WhatsApp Business Account ID from Meta.').max(80),
  phoneNumberId: z.string().trim().min(1).max(80).optional(),
  businessId: z.string().trim().min(1).max(80).optional(),
  code: z.string().trim().min(1).max(2048).optional(),
});
export type HostedEmbeddedSignupCallbackInput = z.infer<typeof hostedEmbeddedSignupCallbackSchema>;

/**
 * E.164: a leading "+", then 1-15 digits, first digit 1-9. Normalization
 * helpers for freeform phone-number *input* (accepting numbers without a
 * leading "+", e.g. "923001234567") deliberately live in
 * apps/web/src/lib/phone.ts, not here — this package's barrel export also
 * re-exports Node-only modules (session-token, password), and any client
 * component importing a runtime value (not just a type) from
 * @cloudvision/shared pulls that Node code into the browser bundle. Pure
 * type/schema exports are fine; new runtime helpers meant for client
 * components should not be added to this file.
 */
export const E164_REGEX = /^\+[1-9]\d{6,14}$/;

const e164 = z
  .string()
  .trim()
  .regex(E164_REGEX, 'Destination number must be in E.164 format, e.g. +15551234567.');

const templateButtonParameterSchema = z.object({
  index: z.number().int().min(0).max(9),
  type: z.enum(['quick_reply', 'url']),
  payload: z.string().trim().min(1).max(2000),
});

/**
 * Sends an approved, previously-synced template. `bodyParameters` fill
 * `{{1}}`, `{{2}}`, … in order; `headerParameter` fills a single text
 * header variable when the template has one; `buttonParameters` fill
 * dynamic URL/quick-reply button variables. All are optional because a
 * template may need none of them.
 */
export const sendTemplateMessageSchema = z.object({
  to: e164,
  templateName: z.string().trim().min(1).max(512),
  language: z.string().trim().min(1).max(32),
  bodyParameters: z.array(z.string().trim().max(2000)).max(20).optional(),
  headerParameter: z.string().trim().max(2000).optional(),
  buttonParameters: z.array(templateButtonParameterSchema).max(10).optional(),
  clientRequestId: z.string().uuid().optional(),
  /** Only used to name a brand-new contact created by this send; ignored if the contact already exists. */
  contactName: z.string().trim().min(1).max(200).optional(),
});
export type SendTemplateMessageInput = z.infer<typeof sendTemplateMessageSchema>;

/**
 * Meta's own naming rule for a new template: lowercase letters, digits, and
 * underscores only (no spaces, no uppercase, no punctuation).
 */
export const TEMPLATE_NAME_REGEX = /^[a-z0-9_]+$/;

/** Sequential `{{1}}`, `{{2}}`, … variable references in a template body/header text. */
export function extractSequentialVariableNumbers(text: string): number[] {
  const matches = [...text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((match) => Number(match[1]));
  return Array.from(new Set(matches)).sort((a, b) => a - b);
}

const templateHeaderInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('NONE') }),
  z.object({ type: z.literal('TEXT'), text: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal('IMAGE'), exampleUrl: z.string().trim().url().max(2000) }),
  z.object({ type: z.literal('VIDEO'), exampleUrl: z.string().trim().url().max(2000) }),
  z.object({ type: z.literal('DOCUMENT'), exampleUrl: z.string().trim().url().max(2000) }),
  z.object({ type: z.literal('LOCATION') }),
]);

const templateButtonInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('QUICK_REPLY'), text: z.string().trim().min(1).max(25) }),
  z.object({ type: z.literal('URL'), text: z.string().trim().min(1).max(25), url: z.string().trim().min(1).max(2000) }),
  z.object({
    type: z.literal('PHONE_NUMBER'),
    text: z.string().trim().min(1).max(25),
    phoneNumber: z.string().trim().regex(E164_REGEX, 'Phone number must be in E.164 format, e.g. +15551234567.'),
  }),
  z.object({ type: z.literal('COPY_CODE'), exampleCode: z.string().trim().min(1).max(15) }),
]);

// Meta's documented WhatsApp template button limits — enforced here as a
// best-effort, honest guardrail; Meta remains the final authority and can
// still reject a template that passes these checks for other reasons (its
// exact response is always surfaced to the user via `statusReason`).
const MAX_TEMPLATE_BUTTONS = 10;
const MAX_PHONE_NUMBER_BUTTONS = 1;
const MAX_URL_BUTTONS = 2;
const MAX_COPY_CODE_BUTTONS = 1;

/**
 * The full definition for a new (or resubmitted) WhatsApp template — the
 * single source of truth for creation validation, enforced server-side
 * (apps/web mirrors a lightweight, non-imported subset of these same rules
 * for live wizard feedback — see apps/web/src/lib/template-validation.ts).
 */
export const createWhatsAppTemplateSchema = z
  .object({
    connectionId: z.string().uuid(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(TEMPLATE_NAME_REGEX, 'Template name must use lowercase letters, numbers, and underscores only.'),
    category: z.enum(TEMPLATE_CATEGORIES),
    language: z.string().trim().min(2).max(32),
    header: templateHeaderInputSchema,
    bodyText: z.string().trim().min(1).max(1024),
    bodyExamples: z.array(z.string().trim().max(512)).max(20).default([]),
    footerText: z.string().trim().max(60).optional(),
    buttons: z.array(templateButtonInputSchema).max(MAX_TEMPLATE_BUTTONS).default([]),
  })
  .superRefine((value, ctx) => {
    const variables = extractSequentialVariableNumbers(value.bodyText);
    variables.forEach((variableNumber, index) => {
      if (variableNumber !== index + 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['bodyText'],
          message: `Body variables must be sequential starting at {{1}} — found {{${variableNumber}}} out of order.`,
        });
      }
    });
    if (variables.length !== value.bodyExamples.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bodyExamples'],
        message: `Provide exactly one example value for each of the ${variables.length} body variable(s) — received ${value.bodyExamples.length}.`,
      });
    }
    if (value.bodyExamples.some((example) => example.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bodyExamples'],
        message: 'Every variable must have a non-empty example value.',
      });
    }

    if (value.category === 'AUTHENTICATION') {
      if (value.header.type !== 'NONE') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['header'],
          message: 'Authentication templates cannot have a custom header.',
        });
      }
      if (value.footerText && value.footerText.trim().length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['footerText'],
          message: 'Authentication templates cannot have a custom footer — Meta adds a security disclaimer automatically.',
        });
      }
      if (value.buttons.some((button) => button.type !== 'COPY_CODE')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['buttons'],
          message: 'Authentication templates only support a single Copy offer code button.',
        });
      }
    }

    const counts = value.buttons.reduce<Partial<Record<TemplateButtonType, number>>>((acc, button) => {
      acc[button.type] = (acc[button.type] ?? 0) + 1;
      return acc;
    }, {});
    if ((counts.PHONE_NUMBER ?? 0) > MAX_PHONE_NUMBER_BUTTONS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['buttons'], message: 'Only one Call phone button is allowed.' });
    }
    if ((counts.URL ?? 0) > MAX_URL_BUTTONS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['buttons'], message: 'Only up to two Visit website buttons are allowed.' });
    }
    if ((counts.COPY_CODE ?? 0) > MAX_COPY_CODE_BUTTONS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['buttons'], message: 'Only one Copy offer code button is allowed.' });
    }
    if ((counts.COPY_CODE ?? 0) > 0 && value.category !== 'MARKETING' && value.category !== 'AUTHENTICATION') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buttons'],
        message: 'Copy offer code buttons are only supported on MARKETING (or AUTHENTICATION) templates.',
      });
    }
  });
export type CreateWhatsAppTemplateInput = z.infer<typeof createWhatsAppTemplateSchema>;

/** Free-form reply — only accepted while the 24h customer-service window is open. */
export const sendReplySchema = z.object({
  body: z.string().trim().min(1, 'Message cannot be empty.').max(4096),
  clientRequestId: z.string().uuid().optional(),
});
export type SendReplyInput = z.infer<typeof sendReplySchema>;

/**
 * Outgoing image reply — the binary file itself arrives as multipart form
 * data (validated separately by the upload interceptor); this schema only
 * covers the accompanying form fields. `caption` matches Meta's own
 * WhatsApp media caption limit (1024 characters).
 */
export const sendImageSchema = z.object({
  caption: z.string().trim().max(1024).optional(),
  clientRequestId: z.string().uuid().optional(),
});
export type SendImageInput = z.infer<typeof sendImageSchema>;

/**
 * Outgoing audio/voice-note reply — the binary file itself arrives as
 * multipart form data (validated separately by the upload interceptor);
 * this schema only covers the accompanying form fields. Deliberately no
 * `caption` field: Meta's audio message object has no caption support.
 */
export const sendAudioSchema = z.object({
  clientRequestId: z.string().uuid().optional(),
});
export type SendAudioInput = z.infer<typeof sendAudioSchema>;

/**
 * "New message" free-form flow: finds-or-creates the contact/conversation
 * for `to`, then sends `body` — only accepted while the 24h
 * customer-service window is already open for that contact (i.e. they've
 * messaged this business within the last 24h). A brand-new contact can
 * never satisfy that, by design — Meta requires an approved template to
 * start a business-initiated conversation.
 */
export const startConversationSchema = z.object({
  to: e164,
  contactName: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1, 'Message cannot be empty.').max(4096),
  clientRequestId: z.string().uuid().optional(),
});
export type StartConversationInput = z.infer<typeof startConversationSchema>;

const contactTagSchema = z.string().trim().min(1).max(40);

/**
 * Manual, single-contact creation — a deliberate typed-in entry, so unlike
 * the bulk import row schema below, `email` (when provided) is validated
 * strictly with `.email()` and rejects the whole request if malformed; the
 * caller can just fix it and resubmit immediately.
 */
export const createContactSchema = z.object({
  name: z.string().trim().min(1, 'Name is required.').max(200),
  waId: e164,
  email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(320).optional(),
  picture: z.string().trim().max(2000).optional(),
  company: z.string().trim().max(200).optional(),
  city: z.string().trim().max(120).optional(),
  tags: z.array(contactTagSchema).max(20).optional(),
  notes: z.string().trim().max(2000).optional(),
});
export type CreateContactInput = z.infer<typeof createContactSchema>;

/**
 * Edits an existing contact. The edit form always resubmits every editable
 * field from its current (pre-filled) state, so every optional field here
 * is also `.nullable()` — an explicit `null` means "clear this field",
 * distinct from `undefined` ("leave unchanged"), matching
 * updateTeamMemberSchema's convention. `name`/`waId` stay non-nullable
 * (never clearable to empty) since every contact must keep both.
 */
export const updateContactSchema = z.object({
  name: z.string().trim().min(1, 'Name is required.').max(200).optional(),
  waId: z.string().trim().regex(E164_REGEX, 'WhatsApp number must be in E.164 format, e.g. +15551234567.').optional(),
  email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(320).nullable().optional(),
  picture: z.string().trim().max(2000).nullable().optional(),
  company: z.string().trim().max(200).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  tags: z.array(contactTagSchema).max(20).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export type UpdateContactInput = z.infer<typeof updateContactSchema>;

export const listContactsQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  groupId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListContactsQuery = z.infer<typeof listContactsQuerySchema>;

/**
 * Creates a new User plus one CompanyMembership per selected workspace (no
 * separate TeamMember model — see packages/shared/src/team.ts). Every
 * `workspaceIds` entry is re-validated server-side against the workspaces
 * the *creating* admin can themselves reach (TeamService.createMember) —
 * never trusted from this shape alone. No confirm-password field by design
 * (Step 7 decision). The new member always starts at role AGENT; role is
 * changed afterward via updateTeamMemberSchema.
 */
export const createTeamMemberSchema = z.object({
  fullName: z.string().trim().min(1, 'Full name is required.').max(200),
  email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(320),
  phone: z.string().trim().regex(E164_REGEX, 'Phone number must be in E.164 format, e.g. +15551234567.').optional(),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(512),
  workspaceIds: z.array(z.string().uuid()).min(1, 'Select at least one workspace.'),
});
export type CreateTeamMemberInput = z.infer<typeof createTeamMemberSchema>;

/**
 * Edits an existing member's profile/role in the current workspace, and/or
 * grants them additional workspaces. `workspaceIds` here is additive only
 * (workspaces to grant, unioned with what the member already has) — it
 * never removes a workspace by omission; removal is the dedicated
 * DELETE /team/members/:userId/workspaces/:companyId route instead, so an
 * update request can never accidentally revoke access.
 */
export const updateTeamMemberSchema = z.object({
  displayName: z.string().trim().min(1, 'Full name cannot be empty.').max(200).optional(),
  phone: z
    .string()
    .trim()
    .regex(E164_REGEX, 'Phone number must be in E.164 format, e.g. +15551234567.')
    .nullable()
    .optional(),
  role: z.enum(MEMBERSHIP_ROLES).optional(),
  addWorkspaceIds: z.array(z.string().uuid()).min(1).optional(),
});
export type UpdateTeamMemberInput = z.infer<typeof updateTeamMemberSchema>;

/**
 * One row from an uploaded CSV/XLSX file, already projected through the
 * user's column mapping (see ContactImportService). `phone` is the only
 * required *field* — matches "the minimum required field is phone" — but a
 * blank cell must never reject the whole batch just because one row is
 * missing it: like `email`, a blank/unparseable `phone` is deliberately NOT
 * rejected at the schema level. ContactImportService.normalizePhone treats
 * an empty string the same as any other unparseable value and classifies
 * that single row `invalid`, leaving the rest of the batch untouched.
 */
export const importContactRowSchema = z.object({
  name: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(64).optional().default(''),
  email: z.string().trim().max(320).optional(),
  picture: z.string().trim().max(2000).optional(),
  company: z.string().trim().max(200).optional(),
  city: z.string().trim().max(120).optional(),
});
export type ImportContactRow = z.infer<typeof importContactRowSchema>;

export const importGroupSelectionSchema = z.union([
  z.object({ mode: z.literal('existing'), groupId: z.string().uuid() }),
  z.object({ mode: z.literal('new'), name: z.string().trim().min(1, 'Group name is required.').max(160) }),
]);
export type ImportGroupSelection = z.infer<typeof importGroupSelectionSchema>;

/**
 * Powers both the wizard's Preview step (`dryRun: true`, nothing is
 * written) and the final Import step (`dryRun: false`) — the exact same
 * request shape and the exact same server-side processing logic either way,
 * so the preview counts can never drift from the real result (see
 * ContactImportService.processImport).
 */
export const importContactsSchema = z.object({
  rows: z.array(importContactRowSchema).min(1, 'The file has no rows to import.').max(5000, 'A single import is limited to 5,000 rows — split larger files.'),
  group: importGroupSelectionSchema,
  dryRun: z.boolean(),
});
export type ImportContactsInput = z.infer<typeof importContactsSchema>;

export const createGroupSchema = z.object({
  name: z.string().trim().min(1, 'Group name is required.').max(160),
  description: z.string().trim().max(500).optional(),
});
export type CreateGroupInput = z.infer<typeof createGroupSchema>;

// --- Campaigns ---

export const createWhatsAppCampaignSchema = z.object({
  name: z.string().trim().min(1, 'Campaign name is required.').max(200),
  groupId: z.string().uuid(),
});
export type CreateWhatsAppCampaignInput = z.infer<typeof createWhatsAppCampaignSchema>;

const whatsAppVariableSourceSchema = z.union([
  z.object({ type: z.literal('contact_field'), field: z.enum(CONTACT_VARIABLE_FIELDS) }),
  z.object({ type: z.literal('static'), value: z.string().trim().max(500) }),
]);

export const variableMappingSchema = z.object({
  header: whatsAppVariableSourceSchema.optional(),
  body: z.array(whatsAppVariableSourceSchema).max(20).optional(),
  buttons: z
    .array(z.object({ index: z.number().int().min(0).max(9), source: whatsAppVariableSourceSchema }))
    .max(10)
    .optional(),
});
export type VariableMappingInput = z.infer<typeof variableMappingSchema>;

/**
 * One PATCH shape shared by every wizard step — a step only ever sends the
 * fields it owns, so this stays a single flat partial schema rather than
 * one-schema-per-step. `undefined` means "leave untouched"; CampaignsService
 * trims an explicit empty string back to null for optional text fields
 * (this is a direct form edit, not a bulk import — unlike
 * ContactImportService, an explicitly cleared field here really should
 * clear the stored value). Email campaigns were removed, so this no longer
 * carries any Email-step fields — see CampaignsService.assertWhatsAppChannel.
 */
export const updateCampaignSchema = z.object({
  name: z.string().trim().min(1, 'Campaign name is required.').max(200).optional(),
  groupId: z.string().uuid().optional(),
  connectionId: z.string().uuid().optional(),
  templateId: z.string().uuid().optional(),
  headerMediaUrl: z.string().trim().url('Enter a valid URL.').max(2000).or(z.literal('')).optional(),
  variableMapping: variableMappingSchema.optional(),
  testPhoneNumber: z.string().trim().regex(E164_REGEX, 'Enter a valid E.164 phone number.').or(z.literal('')).optional(),
  sendRatePerMinute: z.coerce.number().int().min(1).max(6000).optional(),
  scheduledAt: z.string().datetime().or(z.literal('')).optional(),
});
export type UpdateCampaignInput = z.infer<typeof updateCampaignSchema>;

export const listCampaignsQuerySchema = z.object({
  channel: z.enum(CAMPAIGN_CHANNELS).optional(),
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListCampaignsQuery = z.infer<typeof listCampaignsQuerySchema>;

export const listCampaignRecipientsQuerySchema = z.object({
  status: z.enum(['QUEUED', 'SENT', 'DELIVERED', 'READ', 'OPENED', 'CLICKED', 'BOUNCED', 'FAILED', 'UNSUBSCRIBED']).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export type ListCampaignRecipientsQuery = z.infer<typeof listCampaignRecipientsQuerySchema>;

export const updateCampaignSettingsSchema = z.object({
  defaultConnectionId: z.string().uuid().nullable().optional(),
  defaultTestPhoneNumber: z.string().trim().regex(E164_REGEX, 'Enter a valid E.164 phone number.').nullable().optional(),
  defaultWhatsappSendRatePerMinute: z.coerce.number().int().min(1).max(6000).optional(),
  retryFailedMessages: z.boolean().optional(),
  maxRetryAttempts: z.coerce.number().int().min(0).max(20).optional(),
  maxRecipientsPerCampaign: z.coerce.number().int().min(1).nullable().optional(),
  dailySendLimit: z.coerce.number().int().min(1).nullable().optional(),
  monthlySendLimit: z.coerce.number().int().min(1).nullable().optional(),
  defaultGroupId: z.string().uuid().nullable().optional(),
  defaultScheduleTimezone: z.string().trim().min(1).max(80).optional(),
  defaultCampaignNamingFormat: z.string().trim().max(200).nullable().optional(),
});
export type UpdateCampaignSettingsInput = z.infer<typeof updateCampaignSettingsSchema>;

/**
 * `archived=true` lists only archived conversations; omitted/false lists the
 * active Inbox. `assignment` is the Mine/Unassigned/Assigned/All view —
 * "assigned" means assigned to anyone, never "assigned to me".
 */
export const listConversationsQuerySchema = z.object({
  /** Pre-team-inbox clients (apps/mobile) still send this; `view` supersedes it. */
  archived: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  /** Team-inbox tab. Absent means "open", unless `archived=true` was sent. */
  view: z.enum(CONVERSATION_VIEWS).optional(),
  assignment: z.enum(CONVERSATION_ASSIGNMENT_FILTERS).optional().default('all'),
  assignedToUserId: z.string().uuid().optional(),
  priority: z.enum(CONVERSATION_PRIORITIES).optional(),
  aiState: z.enum(CONVERSATION_AI_FILTERS).optional().default('any'),
  /** Repeatable `tagIds`; a conversation matches when its contact holds them all. */
  tagIds: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]))
    .pipe(z.array(z.string().uuid()).max(10)),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(CONVERSATION_PAGE_SIZE),
});
export type ListConversationsQuery = z.output<typeof listConversationsQuerySchema>;

/**
 * Assign or reassign a conversation to a teammate — the target must hold an
 * ACTIVE CompanyMembership in the caller's own organization/company
 * (enforced by InboxService.assignConversation, never trusted from this
 * shape alone). Unassigning is a separate no-body endpoint, mirroring the
 * existing archive/restore pairing.
 */
export const assignConversationSchema = z.object({
  assigneeUserId: z.string().uuid(),
});
export type AssignConversationInput = z.infer<typeof assignConversationSchema>;
