import { describe, expect, it } from 'vitest';
import { resolveWhatsAppVariables, type ContactVariableSourceInput } from '../src/campaigns/campaign-message-builder';

const CONTACT: ContactVariableSourceInput = {
  displayName: 'Jamie Customer',
  waId: '15551234567',
  email: 'jamie@example.com',
  companyName: 'Acme Inc.',
  city: 'Springfield',
};

describe('resolveWhatsAppVariables', () => {
  it('returns undefined when there is no mapping at all', () => {
    expect(resolveWhatsAppVariables(null, CONTACT)).toBeUndefined();
    expect(resolveWhatsAppVariables(undefined, CONTACT)).toBeUndefined();
  });

  it('resolves a contact_field body variable to the matching contact property', () => {
    const components = resolveWhatsAppVariables({ body: [{ type: 'contact_field', field: 'name' }] }, CONTACT);
    expect(components).toEqual([{ type: 'body', parameters: [{ type: 'text', text: 'Jamie Customer' }] }]);
  });

  it('resolves a static body variable to its literal text, ignoring the contact', () => {
    const components = resolveWhatsAppVariables({ body: [{ type: 'static', value: 'Welcome!' }] }, CONTACT);
    expect(components).toEqual([{ type: 'body', parameters: [{ type: 'text', text: 'Welcome!' }] }]);
  });

  it('resolves multiple body variables in order', () => {
    const components = resolveWhatsAppVariables(
      {
        body: [
          { type: 'contact_field', field: 'name' },
          { type: 'contact_field', field: 'companyName' },
        ],
      },
      CONTACT,
    );
    expect(components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Jamie Customer' },
          { type: 'text', text: 'Acme Inc.' },
        ],
      },
    ]);
  });

  it('resolves a header text variable separately from body', () => {
    const components = resolveWhatsAppVariables(
      { header: { type: 'contact_field', field: 'city' }, body: [{ type: 'static', value: 'x' }] },
      CONTACT,
    );
    expect(components).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: 'Springfield' }] },
      { type: 'body', parameters: [{ type: 'text', text: 'x' }] },
    ]);
  });

  it('resolves button url variables by index', () => {
    const components = resolveWhatsAppVariables(
      { buttons: [{ index: 0, source: { type: 'contact_field', field: 'waId' } }] },
      CONTACT,
    );
    expect(components).toEqual([
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '15551234567' }] },
    ]);
  });

  it('a missing contact field resolves to an empty string rather than throwing', () => {
    const contactMissingCity: ContactVariableSourceInput = { ...CONTACT, city: null };
    const components = resolveWhatsAppVariables({ body: [{ type: 'contact_field', field: 'city' }] }, contactMissingCity);
    expect(components).toEqual([{ type: 'body', parameters: [{ type: 'text', text: '' }] }]);
  });
});
