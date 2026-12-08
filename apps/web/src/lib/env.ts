/** Server-only config. Never imported from a 'use client' file. */
export const webEnv = {
  apiInternalUrl: process.env.API_INTERNAL_URL ?? 'http://localhost:4100',
  webOrigin: process.env.WEB_ORIGIN ?? 'http://localhost:3100',
};
