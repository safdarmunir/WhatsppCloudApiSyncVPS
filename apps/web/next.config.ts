import path from 'node:path';
import type { NextConfig } from 'next';

/**
 * Content-Security-Policy for the portal (P1).
 *
 * Every source below is required by something that already exists in this
 * app — nothing speculative:
 *   - connect.facebook.net / *.facebook.com  : the Facebook JS SDK and the
 *     Embedded Signup popup + the iframes the SDK injects.
 *   - img-src https:                          : Contact.pictureUrl is a
 *     free-form URL supplied by CSV import (see the audit's S-11); blob:
 *     and data: cover locally-previewed image attachments.
 *   - media-src / worker-src blob:            : the inbox voice recorder
 *     (public/opus-recorder runs in a Web Worker and produces blob: audio).
 *   - 'unsafe-inline' in script-src           : Next.js App Router injects
 *     inline bootstrap/hydration scripts and has no nonce plumbing in this
 *     codebase. Removing it requires a nonce middleware — deliberately out
 *     of Phase 1 scope, and tracked as a follow-up.
 *
 * `frame-ancestors 'none'` is the modern clickjacking control and does not
 * restrict Embedded Signup, which opens Meta in a popup and injects iframes
 * *into* this page (governed by frame-src, not frame-ancestors).
 */
const CSP_DIRECTIVES = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "script-src 'self' 'unsafe-inline' https://connect.facebook.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' https://graph.facebook.com https://www.facebook.com https://connect.facebook.net",
  'frame-src https://www.facebook.com https://web.facebook.com https://staticxx.facebook.com',
].join('; ');

/**
 * report-only (default) | enforce | off.
 *
 * Defaults to report-only deliberately. A CSP that breaks Embedded Signup
 * would break customer onboarding, and that flow can only be verified in a
 * real browser against real Meta assets — which this change set could not
 * do. Report-only gives the violation telemetry needed to confirm the
 * directive list above, then flip to `enforce`. This is the "do not
 * introduce an overly restrictive CSP without testing required resources"
 * path, not a permanent state.
 */
const cspMode = process.env.CONTENT_SECURITY_POLICY_MODE ?? 'report-only';

function cspHeaders(): Array<{ key: string; value: string }> {
  if (cspMode === 'off') return [];
  const key =
    cspMode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
  return [{ key, value: CSP_DIRECTIVES }];
}

const nextConfig: NextConfig = {
  // Emits .next/standalone: a self-contained server with only the modules
  // actually reachable from the build, traced by Next. This is what lets the
  // production image ship without node_modules — the single biggest size win
  // available here (the previous image carried the whole workspace tree).
  output: 'standalone',
  // The repo root is two levels up; without this Next traces from apps/web and
  // misses workspace packages hoisted to the root node_modules.
  outputFileTracingRoot: path.join(__dirname, '../..'),
  transpilePackages: ['@cloudvision/ui'],
  eslint: {
    ignoreDuringBuilds: false,
  },
  // Next advertises itself with `X-Powered-By: Next.js` by default; the
  // version-adjacent fingerprint is free reconnaissance and of no use to a
  // client.
  poweredByHeader: false,
  async headers() {
    return [
      {
        // Every route, including the /api/backend BFF proxy. These headers
        // only ever constrain browsers, so proxied API responses are
        // unaffected in substance.
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // SAMEORIGIN rather than DENY: still blocks cross-origin
          // clickjacking, while leaving any same-origin embedding this app
          // may rely on intact.
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            // The inbox voice recorder needs the microphone on this origin;
            // everything else is denied outright.
            value: 'camera=(), geolocation=(), microphone=(self), payment=(), usb=()',
          },
          // HSTS is only asserted in production. Sending it in development
          // would pin localhost to https in the developer's browser for a
          // year, which is a genuinely disruptive footgun.
          ...(process.env.NODE_ENV === 'production'
            ? [
                {
                  key: 'Strict-Transport-Security',
                  value: 'max-age=31536000; includeSubDomains',
                },
              ]
            : []),
          ...cspHeaders(),
        ],
      },
    ];
  },
};

export default nextConfig;
