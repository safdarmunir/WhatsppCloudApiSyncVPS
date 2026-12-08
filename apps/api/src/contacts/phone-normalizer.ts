import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/**
 * Hand-rolled, deliberately non-exhaustive map of common country *names*
 * (as free text, matching how Company.country was captured at signup — no
 * controlled vocabulary) to ISO 3166-1 alpha-2 codes. Only used as a
 * best-effort fallback (see normalizePhone step 4) — an unmapped country
 * name just means that fallback step is skipped, never an error.
 */
const COUNTRY_NAME_TO_ISO2: Record<string, CountryCode> = {
  'united states': 'US',
  usa: 'US',
  'united states of america': 'US',
  'united kingdom': 'GB',
  uk: 'GB',
  'great britain': 'GB',
  pakistan: 'PK',
  india: 'IN',
  bangladesh: 'BD',
  'sri lanka': 'LK',
  canada: 'CA',
  australia: 'AU',
  'new zealand': 'NZ',
  germany: 'DE',
  france: 'FR',
  italy: 'IT',
  spain: 'ES',
  netherlands: 'NL',
  belgium: 'BE',
  switzerland: 'CH',
  austria: 'AT',
  sweden: 'SE',
  norway: 'NO',
  denmark: 'DK',
  finland: 'FI',
  ireland: 'IE',
  portugal: 'PT',
  poland: 'PL',
  greece: 'GR',
  turkey: 'TR',
  russia: 'RU',
  ukraine: 'UA',
  china: 'CN',
  japan: 'JP',
  'south korea': 'KR',
  korea: 'KR',
  singapore: 'SG',
  malaysia: 'MY',
  indonesia: 'ID',
  thailand: 'TH',
  philippines: 'PH',
  vietnam: 'VN',
  taiwan: 'TW',
  'hong kong': 'HK',
  'united arab emirates': 'AE',
  uae: 'AE',
  'saudi arabia': 'SA',
  qatar: 'QA',
  kuwait: 'KW',
  bahrain: 'BH',
  oman: 'OM',
  jordan: 'JO',
  egypt: 'EG',
  israel: 'IL',
  lebanon: 'LB',
  iraq: 'IQ',
  iran: 'IR',
  'south africa': 'ZA',
  nigeria: 'NG',
  kenya: 'KE',
  ghana: 'GH',
  morocco: 'MA',
  algeria: 'DZ',
  tunisia: 'TN',
  ethiopia: 'ET',
  brazil: 'BR',
  mexico: 'MX',
  argentina: 'AR',
  chile: 'CL',
  colombia: 'CO',
  peru: 'PE',
  venezuela: 'VE',
  ecuador: 'EC',
  uruguay: 'UY',
  paraguay: 'PY',
  bolivia: 'BO',
  afghanistan: 'AF',
  nepal: 'NP',
  bhutan: 'BT',
  myanmar: 'MM',
  cambodia: 'KH',
  laos: 'LA',
  mongolia: 'MN',
  kazakhstan: 'KZ',
  uzbekistan: 'UZ',
  azerbaijan: 'AZ',
  georgia: 'GE',
  armenia: 'AM',
  'czech republic': 'CZ',
  czechia: 'CZ',
  slovakia: 'SK',
  hungary: 'HU',
  romania: 'RO',
  bulgaria: 'BG',
  croatia: 'HR',
  serbia: 'RS',
  slovenia: 'SI',
  estonia: 'EE',
  latvia: 'LV',
  lithuania: 'LT',
  iceland: 'IS',
  luxembourg: 'LU',
  malta: 'MT',
  cyprus: 'CY',
};

function resolveDefaultCountry(companyCountry?: string | null): CountryCode | undefined {
  if (!companyCountry) return undefined;
  return COUNTRY_NAME_TO_ISO2[companyCountry.trim().toLowerCase()];
}

export interface NormalizedPhone {
  /** E.164 with a leading "+", e.g. "+923480043322". */
  e164: string;
  /** Digits only, no "+" — Meta's wa_id convention; what Contact.waId stores. */
  waId: string;
}

/**
 * Layered normalization, in priority order:
 *   1. Already has a leading "+" → parse as international.
 *   2. Starts with "00" → treat as the international-dialing "+" prefix.
 *   3. Otherwise, assume the digits already include a country code — this
 *      matches Meta's own `wa_id` convention and the documented sample CSV
 *      format exactly (e.g. "923480043322") — and try "+<digits>".
 *   4. If that doesn't validate, fall back to treating the digits as a
 *      *local* number using the workspace's Company.country as the default
 *      region (best-effort name→ISO2 lookup above; an unmapped country name
 *      just means this step is skipped).
 * Returns null if none of the above produces a valid, real phone number —
 * the caller (ContactImportService) treats that as an invalid row.
 */
export function normalizePhone(raw: string, companyCountry?: string | null): NormalizedPhone | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates: string[] = [];
  if (trimmed.startsWith('+')) {
    candidates.push(trimmed);
  } else if (trimmed.startsWith('00')) {
    const digits = trimmed.slice(2).replace(/\D/g, '');
    if (digits) candidates.push(`+${digits}`);
  } else {
    const digits = trimmed.replace(/\D/g, '');
    if (digits) candidates.push(`+${digits}`);
  }

  for (const candidate of candidates) {
    const parsed = parsePhoneNumberFromString(candidate);
    if (parsed?.isValid()) {
      return { e164: parsed.number, waId: parsed.number.replace(/^\+/, '') };
    }
  }

  const defaultCountry = resolveDefaultCountry(companyCountry);
  if (defaultCountry) {
    const digitsOnly = trimmed.replace(/\D/g, '');
    if (digitsOnly) {
      const parsed = parsePhoneNumberFromString(digitsOnly, defaultCountry);
      if (parsed?.isValid()) {
        return { e164: parsed.number, waId: parsed.number.replace(/^\+/, '') };
      }
    }
  }

  return null;
}
