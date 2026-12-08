/**
 * Client-side mirror of the authoritative server-side validation in
 * packages/shared/src/schemas.ts (`createWhatsAppTemplateSchema`) — kept as
 * a standalone, zero-package-import file (not a duplicate-and-import of a
 * shared runtime value) so the create-template wizard gets live inline
 * feedback without needing to import anything from `@cloudvision/shared` at
 * runtime (a client component doing that pulls the whole barrel — including
 * Node-only modules like session-token/password — into the browser bundle;
 * see CONTACT_VARIABLE_FIELDS in whatsapp-campaign-wizard.tsx for the same
 * documented convention). The server always re-validates independently and
 * is the final authority — this file exists purely for UX, not security.
 */

export const TEMPLATE_NAME_REGEX = /^[a-z0-9_]+$/;

export type TemplateCategoryDraft = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
export type TemplateHeaderTypeDraft = 'NONE' | 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT' | 'LOCATION';
export type TemplateButtonTypeDraft = 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER' | 'COPY_CODE';

export interface TemplateHeaderDraft {
  type: TemplateHeaderTypeDraft;
  text?: string;
  exampleUrl?: string;
}

export interface TemplateButtonDraft {
  type: TemplateButtonTypeDraft;
  text: string;
  url?: string;
  phoneNumber?: string;
  exampleCode?: string;
}

export interface TemplateDraft {
  name: string;
  category: TemplateCategoryDraft;
  language: string;
  header: TemplateHeaderDraft;
  bodyText: string;
  bodyExamples: string[];
  footerText?: string;
  buttons: TemplateButtonDraft[];
}

const MAX_TEMPLATE_BUTTONS = 10;
const MAX_PHONE_NUMBER_BUTTONS = 1;
const MAX_URL_BUTTONS = 2;
const MAX_COPY_CODE_BUTTONS = 1;

export function extractSequentialVariableNumbers(text: string): number[] {
  const matches = [...text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((match) => Number(match[1]));
  return Array.from(new Set(matches)).sort((a, b) => a - b);
}

export function isValidTemplateName(name: string): boolean {
  return TEMPLATE_NAME_REGEX.test(name.trim()) && name.trim().length > 0 && name.trim().length <= 512;
}

/** Null when the header step is complete for the current type; an error message otherwise. */
export function validateHeaderStep(header: TemplateHeaderDraft): string | null {
  if (header.type === 'TEXT' && !(header.text ?? '').trim()) {
    return 'Enter the header text.';
  }
  if (header.type === 'TEXT' && (header.text ?? '').trim().length > 60) {
    return 'Header text must be 60 characters or fewer.';
  }
  if ((header.type === 'IMAGE' || header.type === 'VIDEO' || header.type === 'DOCUMENT') && !(header.exampleUrl ?? '').trim()) {
    return 'Provide an example media URL for this header type — Meta requires one for review.';
  }
  return null;
}

/** Null when the body text + examples are consistent; an error message otherwise. */
export function validateBodyStep(bodyText: string, bodyExamples: string[]): string | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return 'Enter the body text.';
  if (trimmed.length > 1024) return 'Body text must be 1024 characters or fewer.';
  const variables = extractSequentialVariableNumbers(bodyText);
  for (let i = 0; i < variables.length; i += 1) {
    if (variables[i] !== i + 1) {
      return `Body variables must be sequential starting at {{1}} — found {{${variables[i]}}} out of order.`;
    }
  }
  if (variables.length !== bodyExamples.length) {
    return `Provide exactly one example value for each of the ${variables.length} body variable(s).`;
  }
  if (bodyExamples.some((example) => example.trim().length === 0)) {
    return 'Every variable must have a non-empty example value.';
  }
  return null;
}

export function validateFooterStep(footerText: string | undefined): string | null {
  if (footerText && footerText.trim().length > 60) {
    return 'Footer text must be 60 characters or fewer.';
  }
  return null;
}

/** Every message returned here blocks submission; an empty array means the buttons step is valid. */
export function validateButtonsStep(buttons: TemplateButtonDraft[], category: TemplateCategoryDraft): string[] {
  const errors: string[] = [];
  if (buttons.length > MAX_TEMPLATE_BUTTONS) {
    errors.push(`A template supports at most ${MAX_TEMPLATE_BUTTONS} buttons.`);
  }
  for (const button of buttons) {
    if (!button.text.trim()) {
      errors.push('Every button needs its label text.');
      break;
    }
    if (button.text.trim().length > 25) {
      errors.push('Button text must be 25 characters or fewer.');
      break;
    }
  }
  if (buttons.some((button) => button.type === 'URL' && !(button.url ?? '').trim())) {
    errors.push('Every "Visit website" button needs a URL.');
  }
  if (buttons.some((button) => button.type === 'PHONE_NUMBER' && !/^\+[1-9]\d{6,14}$/.test((button.phoneNumber ?? '').trim()))) {
    errors.push('Every "Call phone" button needs a valid E.164 phone number, e.g. +15551234567.');
  }
  if (buttons.some((button) => button.type === 'COPY_CODE' && !(button.exampleCode ?? '').trim())) {
    errors.push('Every "Copy offer code" button needs an example code.');
  }

  const counts = buttons.reduce<Partial<Record<TemplateButtonTypeDraft, number>>>((acc, button) => {
    acc[button.type] = (acc[button.type] ?? 0) + 1;
    return acc;
  }, {});
  if ((counts.PHONE_NUMBER ?? 0) > MAX_PHONE_NUMBER_BUTTONS) errors.push('Only one Call phone button is allowed.');
  if ((counts.URL ?? 0) > MAX_URL_BUTTONS) errors.push('Only up to two Visit website buttons are allowed.');
  if ((counts.COPY_CODE ?? 0) > MAX_COPY_CODE_BUTTONS) errors.push('Only one Copy offer code button is allowed.');
  if ((counts.COPY_CODE ?? 0) > 0 && category !== 'MARKETING' && category !== 'AUTHENTICATION') {
    errors.push('Copy offer code buttons are only supported on MARKETING (or AUTHENTICATION) templates.');
  }

  if (category === 'AUTHENTICATION' && buttons.some((button) => button.type !== 'COPY_CODE')) {
    errors.push('Authentication templates only support a single Copy offer code button.');
  }
  if (category === 'AUTHENTICATION' && buttons.length > 1) {
    errors.push('Authentication templates support at most one button.');
  }

  return errors;
}

/** Full-draft validation — used to gate the final "Submit to Meta" / "Save as draft" actions. */
export function validateTemplateDraft(draft: TemplateDraft): string[] {
  const errors: string[] = [];
  if (!isValidTemplateName(draft.name)) {
    errors.push('Template name must use lowercase letters, numbers, and underscores only.');
  }
  if (!draft.language.trim()) {
    errors.push('Select a language.');
  }

  if (draft.category === 'AUTHENTICATION' && draft.header.type !== 'NONE') {
    errors.push('Authentication templates cannot have a custom header.');
  }
  const headerError = validateHeaderStep(draft.header);
  if (headerError) errors.push(headerError);

  const bodyError = validateBodyStep(draft.bodyText, draft.bodyExamples);
  if (bodyError) errors.push(bodyError);

  if (draft.category === 'AUTHENTICATION' && draft.footerText && draft.footerText.trim().length > 0) {
    errors.push('Authentication templates cannot have a custom footer — Meta adds a security disclaimer automatically.');
  }
  const footerError = validateFooterStep(draft.footerText);
  if (footerError) errors.push(footerError);

  errors.push(...validateButtonsStep(draft.buttons, draft.category));

  return errors;
}
