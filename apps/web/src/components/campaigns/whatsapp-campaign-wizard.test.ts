import { describe, expect, it } from 'vitest';
import { bodyText, sourceLabel } from './whatsapp-campaign-wizard';

describe('bodyText', () => {
  it('extracts the BODY component text from a template components array', () => {
    const components = [
      { type: 'HEADER', format: 'TEXT', text: 'Hello' },
      { type: 'BODY', text: 'Your order {{1}} has shipped.' },
    ];
    expect(bodyText(components)).toBe('Your order {{1}} has shipped.');
  });

  it('returns an empty string when there is no BODY component', () => {
    expect(bodyText([{ type: 'HEADER', format: 'TEXT', text: 'Hello' }])).toBe('');
  });

  it('returns an empty string for a non-array input', () => {
    expect(bodyText(null)).toBe('');
    expect(bodyText(undefined)).toBe('');
  });
});

describe('sourceLabel', () => {
  it('describes an unset source', () => {
    expect(sourceLabel(undefined)).toBe('Not set');
  });

  it('describes a static source with its quoted value', () => {
    expect(sourceLabel({ type: 'static', value: 'Welcome!' })).toBe('"Welcome!"');
  });

  it('describes a contact_field source with its friendly label', () => {
    expect(sourceLabel({ type: 'contact_field', field: 'name' })).toBe('Contact name');
    expect(sourceLabel({ type: 'contact_field', field: 'companyName' })).toBe('Company');
  });

  it('describes a contact_field source with no field chosen yet as unset', () => {
    expect(sourceLabel({ type: 'contact_field' })).toBe('Not set');
  });
});
