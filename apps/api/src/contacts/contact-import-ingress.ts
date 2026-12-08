import { json } from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { INestApplication } from '@nestjs/common';

/**
 * Route-specific JSON body limit for POST /contacts/import.
 *
 * Nest's built-in parser uses body-parser's 100 kb default, which is right
 * for every other endpoint but silently capped contact import far below the
 * 5,000 rows `importContactsSchema` allows: a realistic 5,000-row file
 * (name, phone, email, company, city) is ~0.8 MB, so anything past roughly
 * 600 rows was rejected with a 413 before validation ever ran.
 *
 * 2 MB is a deliberate, bounded choice — ~2.5x the largest payload the row
 * cap can produce, so a legitimate full-size import always fits while a
 * runaway or hostile body is still refused at the transport layer. The
 * schema's `max(5000)` rows remains the real limit and is unchanged; this
 * only stops transport rejecting a request the schema would accept.
 *
 * Scoped to the one path rather than raised globally: every other endpoint
 * keeps the conservative 100 kb default.
 */
export const CONTACT_IMPORT_MAX_BODY_BYTES = 2 * 1024 * 1024;

export const CONTACT_IMPORT_PATH = '/contacts/import';

const parseLargeJsonBody = json({ limit: CONTACT_IMPORT_MAX_BODY_BYTES });

/**
 * Wrapped rather than passed straight through, and the wrapper's *name*
 * matters.
 *
 * Nest's ExpressAdapter.registerParserMiddleware skips registering a parser
 * whose function name is already on the middleware stack
 * (`isMiddlewareApplied('jsonParser')`). body-parser's `json()` returns a
 * function literally named `jsonParser`, so mounting it directly — even
 * scoped to one path — makes Nest skip its own global JSON parser and every
 * other endpoint silently stops parsing bodies at all.
 *
 * This wrapper has a different name, so Nest still installs its global
 * parsers as usual. Because this one is registered first and body-parser
 * marks a request it has already handled, the import route gets the 2 MB
 * limit and Nest's 100 kb parser passes over it.
 */
export function contactImportBodyLimit(req: Request, res: Response, next: NextFunction): void {
  parseLargeJsonBody(req, res, next);
}

/**
 * Must be called before `app.init()` (as main.ts and the test helper both
 * do), so this runs ahead of Nest's own parser — the same pre-Nest ingress
 * technique configureMetaWebhookIngress uses.
 */
export function configureContactImportBodyLimit(app: INestApplication): void {
  app.use(CONTACT_IMPORT_PATH, contactImportBodyLimit);
}
