import type { ContactVariableField, WhatsAppVariableMapping, WhatsAppVariableSource } from '@cloudvision/shared';

/** The subset of Contact fields variable resolution ever needs — kept narrow and Prisma-shape-agnostic for easy unit testing. */
export interface ContactVariableSourceInput {
  displayName: string | null;
  waId: string;
  email: string | null;
  companyName: string | null;
  city: string | null;
}

function resolveContactField(contact: ContactVariableSourceInput, field: ContactVariableField): string {
  switch (field) {
    case 'name':
      return contact.displayName ?? '';
    case 'waId':
      return contact.waId;
    case 'email':
      return contact.email ?? '';
    case 'companyName':
      return contact.companyName ?? '';
    case 'city':
      return contact.city ?? '';
    default:
      return '';
  }
}

/** A missing/unset source resolves to `''`, never throws — one recipient's blank field must never break the whole send. */
function resolveSource(contact: ContactVariableSourceInput, source: WhatsAppVariableSource | undefined): string {
  if (!source) return '';
  if (source.type === 'static') return source.value ?? '';
  return source.field ? resolveContactField(contact, source.field) : '';
}

/**
 * Builds the Meta `template.components` array from a campaign's stored
 * `variableMapping`, per-recipient. Mirrors TemplatesService's
 * `buildSendComponents`, but driven by the saved mapping instead of a
 * manual per-send form. Media headers (IMAGE/VIDEO/DOCUMENT) are handled
 * separately by CampaignDispatchService using Campaign.headerMediaUrl — this
 * function only ever emits a TEXT header parameter.
 */
export function resolveWhatsAppVariables(
  mapping: WhatsAppVariableMapping | null | undefined,
  contact: ContactVariableSourceInput,
): unknown[] | undefined {
  if (!mapping) return undefined;
  const components: unknown[] = [];

  if (mapping.header) {
    components.push({ type: 'header', parameters: [{ type: 'text', text: resolveSource(contact, mapping.header) }] });
  }

  if (mapping.body && mapping.body.length > 0) {
    components.push({
      type: 'body',
      parameters: mapping.body.map((source) => ({ type: 'text', text: resolveSource(contact, source) })),
    });
  }

  for (const button of mapping.buttons ?? []) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: String(button.index),
      parameters: [{ type: 'text', text: resolveSource(contact, button.source) }],
    });
  }

  return components.length > 0 ? components : undefined;
}
