/**
 * Deliberately web-local (not in @cloudvision/shared): any client component
 * importing a runtime value — not just a type — from @cloudvision/shared
 * pulls that package's whole barrel into the browser bundle, including
 * Node-only modules (session-token, password) that break the webpack
 * build. Keep these here.
 */
export const E164_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * Normalizes freeform phone number input (with or without a leading "+",
 * with spaces/dashes/parens, pasted or typed) into a candidate E.164
 * string. Never throws — an empty or unparseable input returns "". Callers
 * still validate the result against `isValidE164` before trusting it; this
 * only removes formatting noise so e.g. "923001234567" and "+92 300
 * 1234567" both normalize the same way.
 */
export function normalizeE164Input(raw: string): string {
  const digits = raw.trim().replace(/\D/g, '');
  return digits ? `+${digits}` : '';
}

export function isValidE164(value: string): boolean {
  return E164_REGEX.test(value);
}
