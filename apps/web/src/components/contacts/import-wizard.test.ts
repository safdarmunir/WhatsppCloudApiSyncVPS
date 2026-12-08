import { describe, expect, it } from 'vitest';
import { detectColumnMapping } from './import-wizard';

describe('detectColumnMapping', () => {
  it('maps the exact sample CSV header row from the spec ("name,phone,picture")', () => {
    expect(detectColumnMapping(['name', 'phone', 'picture'])).toEqual({
      name: 'name',
      phone: 'phone',
      picture: 'picture',
    });
  });

  it('recognizes common aliases regardless of case, spacing, or separators', () => {
    const mapping = detectColumnMapping(['Full Name', 'WhatsApp Number', 'Email Address', 'Company Name', 'City']);
    expect(mapping).toEqual({
      name: 'Full Name',
      phone: 'WhatsApp Number',
      email: 'Email Address',
      company: 'Company Name',
      city: 'City',
    });
  });

  it('recognizes wa_id / snake_case headers', () => {
    expect(detectColumnMapping(['wa_id', 'full_name'])).toEqual({ phone: 'wa_id', name: 'full_name' });
  });

  it('leaves unrecognized target fields unmapped', () => {
    expect(detectColumnMapping(['Mobile', 'Some Random Column'])).toEqual({ phone: 'Mobile' });
  });

  it('never assigns the same header to two different target fields', () => {
    // "number" only matches `phone`'s alias list, so it can't also be claimed by another field.
    const mapping = detectColumnMapping(['number']);
    const claimedHeaders = Object.values(mapping);
    expect(new Set(claimedHeaders).size).toBe(claimedHeaders.length);
  });

  it('returns an empty mapping for an empty header list', () => {
    expect(detectColumnMapping([])).toEqual({});
  });
});
