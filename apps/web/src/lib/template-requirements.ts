/** Shared by the Templates page's send form and Inbox's New Message dialog. */

export interface RawTemplateComponent {
  type?: string;
  format?: string;
  text?: string;
  buttons?: Array<{ type?: string; text?: string; url?: string }>;
}

export interface TemplateRequirements {
  headerNeedsText: boolean;
  bodyParamCount: number;
  buttonParams: Array<{ index: number; label: string }>;
}

export function parseTemplateRequirements(components: unknown): TemplateRequirements {
  const list = Array.isArray(components) ? (components as RawTemplateComponent[]) : [];
  const header = list.find((c) => c?.type?.toUpperCase() === 'HEADER');
  const body = list.find((c) => c?.type?.toUpperCase() === 'BODY');
  const buttonsComponent = list.find((c) => c?.type?.toUpperCase() === 'BUTTONS');

  const headerNeedsText = Boolean(
    header?.format?.toUpperCase() === 'TEXT' && header.text && /\{\{\s*\d+\s*\}\}/.test(header.text),
  );
  const bodyMatches = body?.text?.match(/\{\{\s*\d+\s*\}\}/g);
  const bodyParamCount = bodyMatches ? new Set(bodyMatches).size : 0;

  const buttonParams: Array<{ index: number; label: string }> = [];
  (buttonsComponent?.buttons ?? []).forEach((button, index) => {
    if (button.type?.toUpperCase() === 'URL' && button.url && /\{\{\s*\d+\s*\}\}/.test(button.url)) {
      buttonParams.push({ index, label: `Button ${index + 1} link parameter` });
    }
  });

  return { headerNeedsText, bodyParamCount, buttonParams };
}

export function componentsSummary(components: unknown): string {
  const list = Array.isArray(components) ? (components as RawTemplateComponent[]) : [];
  if (list.length === 0) return '—';
  return list.map((c) => c.type).filter(Boolean).join(' + ');
}
