'use client';

import { Copy, ExternalLink, Phone, Reply } from 'lucide-react';
import type { ContactVariableField, WhatsAppVariableMapping, WhatsAppVariableSource } from '@cloudvision/shared';
import type { TemplateButtonTypeDraft, TemplateHeaderTypeDraft } from '@/lib/template-validation';

export interface TemplatePreviewButton {
  type: TemplateButtonTypeDraft;
  text: string;
}

export interface TemplatePreviewProps {
  headerType: TemplateHeaderTypeDraft;
  headerText?: string;
  bodyText: string;
  footerText?: string;
  buttons: TemplatePreviewButton[];
}

const BUTTON_ICON: Record<TemplateButtonTypeDraft, typeof Reply> = {
  QUICK_REPLY: Reply,
  URL: ExternalLink,
  PHONE_NUMBER: Phone,
  COPY_CODE: Copy,
};

const HEADER_MEDIA_LABEL: Record<Exclude<TemplateHeaderTypeDraft, 'NONE' | 'TEXT'>, string> = {
  IMAGE: 'Image header',
  VIDEO: 'Video header',
  DOCUMENT: 'Document header',
  LOCATION: 'Location header',
};

/**
 * A static, non-functional approximation of a WhatsApp message bubble —
 * updates live as the wizard's draft state changes, and is reused as-is on
 * the template detail page (fed from `deriveTemplatePreviewFromComponents`)
 * so both views render identically.
 */
export function TemplatePreview({ headerType, headerText, bodyText, footerText, buttons }: TemplatePreviewProps) {
  return (
    <div className="mx-auto w-full max-w-sm rounded-lg bg-[#e5ddd5] p-3 dark:bg-neutral-800">
      <div className="space-y-2 rounded-lg rounded-tl-none bg-white px-3 py-2 text-sm text-neutral-900 shadow dark:bg-neutral-700 dark:text-neutral-50">
        {headerType === 'TEXT' && headerText ? (
          <p className="font-semibold">{headerText}</p>
        ) : headerType !== 'NONE' && headerType !== 'TEXT' ? (
          <div className="flex h-24 items-center justify-center rounded-md bg-neutral-200 text-xs font-medium text-neutral-500 dark:bg-neutral-600 dark:text-neutral-300">
            {HEADER_MEDIA_LABEL[headerType]}
          </div>
        ) : null}

        <p className="whitespace-pre-wrap break-words">{bodyText || 'Your message body will appear here.'}</p>

        {footerText ? <p className="text-xs text-neutral-500 dark:text-neutral-400">{footerText}</p> : null}
      </div>

      {buttons.length > 0 ? (
        <div className="mt-1 space-y-1">
          {buttons.map((button, index) => {
            const Icon = BUTTON_ICON[button.type];
            return (
              <div
                key={index}
                className="flex items-center justify-center gap-2 rounded-lg bg-white px-3 py-2 text-sm font-medium text-sky-600 shadow dark:bg-neutral-700 dark:text-sky-400"
              >
                <Icon className="h-3.5 w-3.5" />
                {button.text || 'Button'}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

interface RawTemplateComponent {
  type?: string;
  format?: string;
  text?: string;
  example?: { body_text?: string[][]; header_handle?: string[] };
  buttons?: Array<{ type?: string; text?: string }>;
}

/** Derives TemplatePreviewProps from Meta's raw stored `components` array (TemplateSummary.components) — used on the template detail page. */
export function deriveTemplatePreviewFromComponents(components: unknown): TemplatePreviewProps {
  const list = Array.isArray(components) ? (components as RawTemplateComponent[]) : [];
  const header = list.find((c) => c?.type?.toUpperCase() === 'HEADER');
  const body = list.find((c) => c?.type?.toUpperCase() === 'BODY');
  const footer = list.find((c) => c?.type?.toUpperCase() === 'FOOTER');
  const buttonsComponent = list.find((c) => c?.type?.toUpperCase() === 'BUTTONS');

  const headerFormat = (header?.format?.toUpperCase() ?? 'NONE') as TemplateHeaderTypeDraft;
  const bodyExample = body?.example?.body_text?.[0] ?? [];
  let bodyText = body?.text ?? '';
  bodyExample.forEach((value, index) => {
    bodyText = bodyText.replace(new RegExp(`\\{\\{\\s*${index + 1}\\s*\\}\\}`, 'g'), value);
  });

  const buttons: TemplatePreviewButton[] = (buttonsComponent?.buttons ?? []).map((button) => ({
    type: (button.type?.toUpperCase() ?? 'QUICK_REPLY') as TemplateButtonTypeDraft,
    text: button.text ?? '',
  }));

  return {
    headerType: header ? headerFormat : 'NONE',
    headerText: header?.format?.toUpperCase() === 'TEXT' ? header.text : undefined,
    bodyText,
    footerText: footer?.text,
    buttons,
  };
}

/** A realistic stand-in recipient — used only to render the live preview locally, never sent anywhere. Mirrors the fields campaign-message-builder.ts#resolveContactField reads. */
export const SAMPLE_PREVIEW_CONTACT: Record<ContactVariableField, string> = {
  name: 'Jane Doe',
  waId: '15551234567',
  email: 'jane@example.com',
  companyName: 'Acme Corp',
  city: 'San Francisco',
};

function resolveSampleSource(source: WhatsAppVariableSource | undefined): string {
  if (!source) return '';
  if (source.type === 'static') return source.value ?? '';
  return source.field ? SAMPLE_PREVIEW_CONTACT[source.field] : '';
}

/**
 * Same idea as deriveTemplatePreviewFromComponents, but substitutes each
 * `{{n}}` slot using the campaign's actual variableMapping (resolved
 * against SAMPLE_PREVIEW_CONTACT) instead of the template's static Meta
 * review examples — this is what makes the Campaigns preview reflect what
 * the user configured, not just the template's own placeholder text. Mirrors
 * the field semantics of apps/api/src/campaigns/campaign-message-builder.ts
 * (resolveWhatsAppVariables) exactly, but stays a pure client-side render —
 * never a network call.
 */
export function resolveTemplatePreviewFromMapping(
  components: unknown,
  mapping: WhatsAppVariableMapping | null | undefined,
): TemplatePreviewProps {
  const list = Array.isArray(components) ? (components as RawTemplateComponent[]) : [];
  const header = list.find((c) => c?.type?.toUpperCase() === 'HEADER');
  const body = list.find((c) => c?.type?.toUpperCase() === 'BODY');
  const footer = list.find((c) => c?.type?.toUpperCase() === 'FOOTER');
  const buttonsComponent = list.find((c) => c?.type?.toUpperCase() === 'BUTTONS');

  const headerFormat = (header?.format?.toUpperCase() ?? 'NONE') as TemplateHeaderTypeDraft;
  let headerText = header?.format?.toUpperCase() === 'TEXT' ? (header.text ?? '') : undefined;
  if (headerText && mapping?.header) {
    headerText = headerText.replace(/\{\{\s*1\s*\}\}/g, resolveSampleSource(mapping.header));
  }

  let bodyText = body?.text ?? '';
  (mapping?.body ?? []).forEach((source, index) => {
    bodyText = bodyText.replace(new RegExp(`\\{\\{\\s*${index + 1}\\s*\\}\\}`, 'g'), resolveSampleSource(source));
  });

  const buttons: TemplatePreviewButton[] = (buttonsComponent?.buttons ?? []).map((button, index) => {
    let text = button.text ?? '';
    const buttonSource = mapping?.buttons?.find((b) => b.index === index)?.source;
    if (buttonSource) {
      text = `${text} → ${resolveSampleSource(buttonSource)}`;
    }
    return { type: (button.type?.toUpperCase() ?? 'QUICK_REPLY') as TemplateButtonTypeDraft, text };
  });

  return {
    headerType: header ? headerFormat : 'NONE',
    headerText,
    bodyText,
    footerText: footer?.text,
    buttons,
  };
}
