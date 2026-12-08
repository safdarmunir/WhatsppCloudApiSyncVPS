/**
 * EXPO_PUBLIC_* vars are inlined into the JS bundle at build time (see
 * app.config.ts and eas.json's per-profile "env" blocks) — this is the
 * sanctioned channel for public, non-secret client config. In a release
 * build (__DEV__ === false) a missing value is a packaging bug: silently
 * falling back to localhost would ship a Play Store build that can never
 * reach the API. Local dev keeps a convenience default so `expo start`
 * works out of the box without a .env file.
 */
function resolvePublicUrl(name: string, value: string | undefined, devFallback: string): string {
  if (value) return value;
  if (__DEV__) return devFallback;
  throw new Error(
    `${name} is not set in this build. Every release build must inject it via eas.json's build-profile "env" block — see apps/mobile/eas.json.`,
  );
}

export const API_BASE_URL = resolvePublicUrl(
  'EXPO_PUBLIC_API_BASE_URL',
  process.env.EXPO_PUBLIC_API_BASE_URL,
  'http://localhost:4100',
);

export const WEB_BASE_URL = resolvePublicUrl(
  'EXPO_PUBLIC_WEB_BASE_URL',
  process.env.EXPO_PUBLIC_WEB_BASE_URL,
  'http://localhost:3100',
);
