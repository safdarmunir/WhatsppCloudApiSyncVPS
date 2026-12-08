import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { runWithRequestContext, type RequestContext } from './request-context';
import type { JsonLogger } from './json-logger';

/** Header used to accept and propagate a correlation id. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Only accept an inbound correlation id that looks like one. Echoing an
 * arbitrary attacker-supplied string into every log line invites log
 * injection and unbounded field sizes.
 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Health probes fire every few seconds forever. Logging them would bury real
 * traffic and dominate log volume/disk on a small VPS.
 */
const UNLOGGED_PATHS = new Set(['/health/live', '/health/ready']);

/**
 * Assigns a correlation id, makes it available to every log line emitted
 * while handling the request, and logs one structured line per completed
 * request (audit B-03 — the API previously had no access log at all).
 *
 * ## What is deliberately NOT logged
 * No headers (they carry `authorization` and `cookie`), no request body, no
 * response body, no query string. The query string is excluded because it can
 * carry ids and search terms; the path template is enough to identify the
 * route. Only the fields below ever appear.
 */
export function createRequestLoggingMiddleware(logger: JsonLogger) {
  return function requestLogging(req: Request, res: Response, next: NextFunction): void {
    const inbound = req.header(REQUEST_ID_HEADER);
    const requestId = inbound && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();

    // Echo it back so a caller (and the web BFF) can correlate its own logs,
    // and so a support conversation can quote a single id.
    res.setHeader(REQUEST_ID_HEADER, requestId);

    const context: RequestContext = {
      requestId,
      method: req.method,
      // req.path excludes the query string by construction.
      path: req.path,
    };

    const startedAt = process.hrtime.bigint();

    runWithRequestContext(context, () => {
      res.on('finish', () => {
        if (UNLOGGED_PATHS.has(req.path)) return;
        // Set by a protection layer that already accounts for this request in
        // its own sampled structured log (e.g. repeated invalid Meta webhook
        // requests), so an attack cannot turn the access log into a flood.
        if (res.locals.accessLogSuppressed === true) return;

        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        const status = res.statusCode;
        // 5xx is a defect, 4xx is a client problem worth seeing, the rest is
        // routine traffic.
        const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'log';

        logger.event(level, 'http.request', {
          method: context.method,
          path: context.path,
          status,
          durationMs: Math.round(durationMs * 100) / 100,
          // Present only once SessionGuard has resolved the actor.
          userId: context.userId,
          organizationId: context.organizationId,
          companyId: context.companyId,
        });
      });

      next();
    });
  };
}
