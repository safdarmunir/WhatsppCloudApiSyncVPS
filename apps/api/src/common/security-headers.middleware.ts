import type { NextFunction, Request, Response } from 'express';
import { loadEnv } from '../env';

/**
 * Baseline security response headers for the API (P1).
 *
 * Deliberately hand-rolled rather than pulling in helmet: the API serves
 * JSON and streamed media only — it renders no HTML — so exactly four
 * headers are meaningful here, and writing them explicitly keeps the
 * dependency surface (and the reasoning) small. The browser-facing HTML
 * policy, including Content-Security-Policy, belongs to apps/web and lives
 * in its next.config.ts.
 *
 * Applied to every route including the Meta webhook. None of these headers
 * affects a server-to-server caller like Meta's webhook delivery or the
 * Graph API — they only constrain browsers — so webhook delivery and
 * Embedded Signup are unaffected.
 */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  const env = loadEnv();

  // Stops a browser from MIME-sniffing a JSON response into something
  // executable.
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // The API has no UI and must never be framed. `frame-ancestors` is the
  // modern control; X-Frame-Options is kept for older browsers that ignore
  // it. This does not affect Embedded Signup, which opens Meta's own page in
  // a popup/iframe hosted by apps/web — it never frames this API.
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");

  // Never leak an authenticated API URL (which can carry ids in the path) to
  // a third-party origin through the Referer header.
  res.setHeader('Referrer-Policy', 'no-referrer');

  // HSTS is only meaningful over TLS, and asserting it in local development
  // would pin `localhost` to https in the developer's browser for a year —
  // a genuinely disruptive footgun. Production is https-only, enforced at
  // boot by the WEB_ORIGIN check in env.ts.
  if (env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}
