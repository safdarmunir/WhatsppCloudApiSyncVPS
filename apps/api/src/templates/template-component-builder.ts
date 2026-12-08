import { extractSequentialVariableNumbers, type CreateWhatsAppTemplateInput } from '@cloudvision/shared';

/**
 * Turns a validated template definition into Meta's own uppercase
 * HEADER/BODY/FOOTER/BUTTONS component array — the exact shape both stored
 * in `WhatsAppTemplate.components` (so the rest of the app, e.g.
 * parseTemplateRequirements, never needs to special-case locally-created
 * templates) and submitted to `POST /{waba_id}/message_templates`. Not to be
 * confused with `buildSendComponents` in templates.service.ts, which builds
 * the lowercase `template.components` shape a *message send* request uses —
 * two different Meta API surfaces with two different casing conventions.
 */
export function buildTemplateComponents(input: CreateWhatsAppTemplateInput): unknown[] {
  const components: unknown[] = [];

  if (input.header.type !== 'NONE') {
    const header: Record<string, unknown> = { type: 'HEADER', format: input.header.type };
    if (input.header.type === 'TEXT') {
      header.text = input.header.text;
    } else if (input.header.type === 'IMAGE' || input.header.type === 'VIDEO' || input.header.type === 'DOCUMENT') {
      header.example = { header_handle: [input.header.exampleUrl] };
    }
    components.push(header);
  }

  const bodyVariables = extractSequentialVariableNumbers(input.bodyText);
  const body: Record<string, unknown> = { type: 'BODY', text: input.bodyText };
  if (bodyVariables.length > 0) {
    body.example = { body_text: [input.bodyExamples] };
  }
  components.push(body);

  if (input.footerText && input.footerText.trim().length > 0) {
    components.push({ type: 'FOOTER', text: input.footerText.trim() });
  }

  if (input.buttons.length > 0) {
    components.push({
      type: 'BUTTONS',
      buttons: input.buttons.map((button) => {
        switch (button.type) {
          case 'QUICK_REPLY':
            return { type: 'QUICK_REPLY', text: button.text };
          case 'URL':
            return { type: 'URL', text: button.text, url: button.url };
          case 'PHONE_NUMBER':
            return { type: 'PHONE_NUMBER', text: button.text, phone_number: button.phoneNumber };
          case 'COPY_CODE':
            return { type: 'COPY_CODE', example: button.exampleCode };
        }
      }),
    });
  }

  return components;
}
