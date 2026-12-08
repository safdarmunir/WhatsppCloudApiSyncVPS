import { describe, expect, it } from 'vitest';
import {
  extractSequentialVariableNumbers,
  isValidTemplateName,
  validateBodyStep,
  validateButtonsStep,
  validateTemplateDraft,
} from './template-validation';

describe('isValidTemplateName', () => {
  it('accepts lowercase letters, numbers, and underscores', () => {
    expect(isValidTemplateName('order_confirmation_v2')).toBe(true);
  });

  it('rejects uppercase letters, spaces, and punctuation', () => {
    expect(isValidTemplateName('Order Confirmation!')).toBe(false);
  });

  it('rejects an empty name', () => {
    expect(isValidTemplateName('')).toBe(false);
  });
});

describe('extractSequentialVariableNumbers', () => {
  it('extracts distinct, sorted variable numbers', () => {
    expect(extractSequentialVariableNumbers('Hi {{2}}, code {{1}}, again {{2}}')).toEqual([1, 2]);
  });

  it('returns an empty array when there are no variables', () => {
    expect(extractSequentialVariableNumbers('Hello there')).toEqual([]);
  });
});

describe('validateBodyStep', () => {
  it('is null (valid) when variables are sequential and every example is filled', () => {
    expect(validateBodyStep('Hi {{1}}, order {{2}}', ['Jane', '12345'])).toBeNull();
  });

  it('flags non-sequential variables', () => {
    expect(validateBodyStep('Hi {{1}}, code {{3}}', ['a', 'b'])).toMatch(/sequential/i);
  });

  it('flags a mismatched example count', () => {
    expect(validateBodyStep('Hi {{1}}, order {{2}}', ['Jane'])).toMatch(/example value/i);
  });

  it('flags an empty example value', () => {
    expect(validateBodyStep('Hi {{1}}', [''])).toMatch(/non-empty/i);
  });

  it('flags empty body text', () => {
    expect(validateBodyStep('', [])).toMatch(/enter the body text/i);
  });
});

describe('validateButtonsStep', () => {
  it('is empty (valid) for a single well-formed quick reply button', () => {
    expect(validateButtonsStep([{ type: 'QUICK_REPLY', text: 'Yes' }], 'MARKETING')).toEqual([]);
  });

  it('rejects more than one Call phone button', () => {
    const errors = validateButtonsStep(
      [
        { type: 'PHONE_NUMBER', text: 'Call 1', phoneNumber: '+15551234567' },
        { type: 'PHONE_NUMBER', text: 'Call 2', phoneNumber: '+15551234568' },
      ],
      'UTILITY',
    );
    expect(errors.some((message) => /one call phone/i.test(message))).toBe(true);
  });

  it('rejects a Copy offer code button on a UTILITY template', () => {
    const errors = validateButtonsStep([{ type: 'COPY_CODE', text: '', exampleCode: 'SAVE10' }], 'UTILITY');
    expect(errors.some((message) => /copy offer code/i.test(message))).toBe(true);
  });

  it('rejects an invalid E.164 phone number on a Call phone button', () => {
    const errors = validateButtonsStep([{ type: 'PHONE_NUMBER', text: 'Call us', phoneNumber: 'not-a-number' }], 'UTILITY');
    expect(errors.some((message) => /E\.164/i.test(message))).toBe(true);
  });

  it('rejects more than one button on an AUTHENTICATION template', () => {
    const errors = validateButtonsStep(
      [
        { type: 'COPY_CODE', text: '', exampleCode: 'A' },
        { type: 'COPY_CODE', text: '', exampleCode: 'B' },
      ],
      'AUTHENTICATION',
    );
    expect(errors.some((message) => /at most one button/i.test(message))).toBe(true);
  });
});

describe('validateTemplateDraft', () => {
  it('is empty (valid) for a well-formed text template', () => {
    const errors = validateTemplateDraft({
      name: 'order_confirmation',
      category: 'UTILITY',
      language: 'en_US',
      header: { type: 'NONE' },
      bodyText: 'Hi {{1}}, your order {{2}} has shipped.',
      bodyExamples: ['Jane', '12345'],
      footerText: '',
      buttons: [],
    });
    expect(errors).toEqual([]);
  });

  it('flags an invalid name, a bad header, and missing examples all at once', () => {
    const errors = validateTemplateDraft({
      name: 'Invalid Name',
      category: 'UTILITY',
      language: 'en_US',
      header: { type: 'IMAGE' },
      bodyText: 'Hi {{1}}',
      bodyExamples: [],
      footerText: '',
      buttons: [],
    });
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  it('flags a custom header on an AUTHENTICATION template', () => {
    const errors = validateTemplateDraft({
      name: 'otp_code',
      category: 'AUTHENTICATION',
      language: 'en_US',
      header: { type: 'TEXT', text: 'Verify' },
      bodyText: 'Your code is {{1}}.',
      bodyExamples: ['123456'],
      footerText: '',
      buttons: [],
    });
    expect(errors.some((message) => /cannot have a custom header/i.test(message))).toBe(true);
  });
});
