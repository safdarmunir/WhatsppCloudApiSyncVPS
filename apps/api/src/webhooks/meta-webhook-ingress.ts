import { Injectable, Logger, type INestApplication } from '@nestjs/common';
import { raw } from 'body-parser';
import type { NextFunction, Request, Response } from 'express';
import { verifyMetaWebhookSignature } from '@cloudvision/shared';
import { loadEnv } from '../env';

/** The signed Meta webhook delivery route (POST). GET verification is not gated here. */
export const META_WEBHOOK_PATH = '/webhooks/meta/whatsapp';

/**
 * Largest body accepted on the webhook route. Meta documents that "Webhook
 * payloads can be up to 3 MB"; 3 MiB covers that under either reading of
 * "MB". Before this route had its own parser it inherited Nest's global JSON
 * parser and body-parser's 100 KB default, so a legitimate large delivery got
 * a 413 before reaching the route — and Meta retries a non-200 for 7 days.
 */
export const META_WEBHOOK_MAX_BODY_BYTES = 3 * 1024 * 1024;

/**
 * Failed verifications (bad/missing signature, oversized or unreadable body)
 * tolerated from one source per window before that source is refused outright.
 * Legitimate Meta traffic never fails verification, so this can be strict.
 */
export const META_WEBHOOK_INVALID_BUDGET = 30;
export const META_WEBHOOK_INVALID_WINDOW_MS = 60_000;

/**
 * Bound on tracked sources, so an attacker cycling addresses cannot turn the
 * protection into a memory-exhaustion vector.
 */
const MAX_TRACKED_SOURCES = 50_000;

export interface MetaWebhookIngressRequest extends Request {
  rawBody?: Buffer;
  /**
   * Set only by the ingress middleware, and only after HMAC verification of
   * the exact raw body succeeded. A server-side property — nothing a client
   * sends can set it.
   */
  metaWebhookSignatureVerified?: true;
}

interface SourceRecord {
  count: number;
  resetAt: number;
  /** Rejections in this window that were not individually logged. */
  suppressed: number;
}

export interface RejectionRecord {
  count: number;
  /** True exactly once per window: the rejection that exhausted the budget. */
  becameBlocked: boolean;
  /** True for the first rejection of a window — the one worth a log line. */
  firstInWindow: boolean;
  /** Suppressed (unlogged) rejections from this source's previous window. */
  previouslySuppressed: number;
}

/**
 * Per-process record of *failed* webhook verifications by source IP.
 *
 * Deliberately in memory, not Redis: it is fed exclusively by unauthenticated
 * traffic that failed verification, and a Redis round-trip per attacker
 * request would hand that traffic a way to generate Redis load. It is an
 * abuse control, not a correctness mechanism: with N API replicas the budget
 * is effectively N × per source, which still bounds the per-process cost.
 * Verified Meta traffic never touches it.
 */
@Injectable()
export class MetaWebhookAbuseGate {
  private readonly sources = new Map<string, SourceRecord>();

  public isBlocked(source: string, now: number = Date.now()): { blocked: boolean; retryAfterSeconds: number } {
    const record = this.sources.get(source);
    if (!record || record.resetAt <= now || record.count < META_WEBHOOK_INVALID_BUDGET) {
      return { blocked: false, retryAfterSeconds: 0 };
    }
    return { blocked: true, retryAfterSeconds: Math.max(1, Math.ceil((record.resetAt - now) / 1000)) };
  }

  public recordRejection(source: string, now: number = Date.now()): RejectionRecord {
    let record = this.sources.get(source);
    let previouslySuppressed = 0;
    if (!record || record.resetAt <= now) {
      previouslySuppressed = record?.suppressed ?? 0;
      this.makeRoom(now);
      record = { count: 0, resetAt: now + META_WEBHOOK_INVALID_WINDOW_MS, suppressed: 0 };
      this.sources.delete(source);
      this.sources.set(source, record);
    }
    record.count += 1;
    const firstInWindow = record.count === 1;
    if (!firstInWindow) record.suppressed += 1;
    return {
      count: record.count,
      becameBlocked: record.count === META_WEBHOOK_INVALID_BUDGET,
      firstInWindow,
      previouslySuppressed,
    };
  }

  /** Counts a refusal of an already-blocked source (never logged individually). */
  public recordBlockedRefusal(source: string): void {
    const record = this.sources.get(source);
    if (record) record.suppressed += 1;
  }

  public trackedSources(): number {
    return this.sources.size;
  }

  private makeRoom(now: number): void {
    if (this.sources.size < MAX_TRACKED_SOURCES) return;
    for (const [key, record] of this.sources) {
      if (record.resetAt <= now) this.sources.delete(key);
    }
    // Still full of live records: drop the oldest tenth (Map preserves
    // insertion order). Bounded memory matters more than perfectly retaining
    // counters for an attacker spread over tens of thousands of addresses.
    if (this.sources.size >= MAX_TRACKED_SOURCES) {
      let toDrop = Math.ceil(MAX_TRACKED_SOURCES / 10);
      for (const key of this.sources.keys()) {
        if (toDrop-- <= 0) break;
        this.sources.delete(key);
      }
    }
  }
}

const logger = new Logger('MetaWebhookIngress');

/** A misconfigured secret fails every delivery; say so at most once a minute. */
const CONFIG_ERROR_LOG_INTERVAL_MS = 60_000;
let lastConfigErrorLoggedAt = 0;

function sourceOf(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

function isWebhookDelivery(req: Request): boolean {
  // Express routing is case-insensitive and tolerates a trailing slash, so the
  // match here must be at least as loose as the route it protects.
  return req.method === 'POST' && req.path.replace(/\/+$/, '').toLowerCase() === META_WEBHOOK_PATH;
}

function send(res: Response, status: number, error: string, message: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ statusCode: status, error, message, ...extra });
}

/**
 * Pre-authentication pipeline for `POST /webhooks/meta/whatsapp`, mounted
 * before Nest's global body parsers:
 *
 *   1. a source that already exhausted its invalid-request budget is refused
 *      (429) before a single body byte is read;
 *   2. the raw body is read — never JSON-parsed — under a hard size cap, with
 *      compressed bodies refused (no decompression work for unauthenticated
 *      senders);
 *   3. X-Hub-Signature-256 is verified over those exact bytes;
 *   4. only then is the request marked verified and passed to Nest.
 *
 * Every failure in 2–3 counts against the source's budget. A verified request
 * is not subject to any per-IP limit: the signature, not the address, is what
 * identifies Meta, and many deliveries share a few Meta egress addresses.
 * Nothing about a request's headers grants anything — the privilege is the
 * result of step 3 succeeding.
 *
 * Logging never includes the body, the signature header or the secret. One
 * line per source per window for rejections (plus one when a source becomes
 * blocked); the remaining rejections are counted and the access log line for
 * them is suppressed, so an attack cannot flood the logs.
 */
export function createMetaWebhookIngressMiddleware(gate: MetaWebhookAbuseGate) {
  const readRawBody = raw({ type: () => true, limit: META_WEBHOOK_MAX_BODY_BYTES, inflate: false });

  const reject = (
    req: Request,
    res: Response,
    status: number,
    reason: string,
    message: string,
    options: { unreadBody?: boolean } = {},
  ): void => {
    const source = sourceOf(req);
    const record = gate.recordRejection(source);
    if (record.firstInWindow) {
      logger.warn(
        JSON.stringify({
          event: 'meta_webhook.rejected',
          reason,
          status,
          sourceIp: source,
          suppressedInPreviousWindow: record.previouslySuppressed,
        }),
      );
    } else {
      res.locals.accessLogSuppressed = true;
    }
    if (record.becameBlocked) {
      logger.warn(
        JSON.stringify({
          event: 'meta_webhook.source_blocked',
          sourceIp: source,
          failures: record.count,
          windowSeconds: META_WEBHOOK_INVALID_WINDOW_MS / 1000,
        }),
      );
    }
    // Do not keep a connection alive whose request body was never consumed.
    if (options.unreadBody) res.setHeader('Connection', 'close');
    const error =
      { 400: 'Bad Request', 401: 'Unauthorized', 413: 'Payload Too Large', 415: 'Unsupported Media Type' }[status] ??
      'Bad Request';
    send(res, status, error, message);
  };

  return function metaWebhookIngress(req: Request, res: Response, next: NextFunction): void {
    if (!isWebhookDelivery(req)) {
      next();
      return;
    }
    const source = sourceOf(req);

    const block = gate.isBlocked(source);
    if (block.blocked) {
      gate.recordBlockedRefusal(source);
      res.locals.accessLogSuppressed = true;
      res.setHeader('Retry-After', String(block.retryAfterSeconds));
      res.setHeader('Connection', 'close');
      send(res, 429, 'Too Many Requests', 'Too many invalid webhook requests.', {
        retryAfterSeconds: block.retryAfterSeconds,
      });
      return;
    }

    const secret = loadEnv().META_APP_SECRET;
    if (!secret) {
      // A server misconfiguration, not the sender's fault: not counted against
      // the source, and 503 so Meta keeps retrying until it is fixed.
      const now = Date.now();
      if (now - lastConfigErrorLoggedAt >= CONFIG_ERROR_LOG_INTERVAL_MS) {
        lastConfigErrorLoggedAt = now;
        logger.error(JSON.stringify({ event: 'meta_webhook.secret_not_configured' }));
      } else {
        res.locals.accessLogSuppressed = true;
      }
      res.setHeader('Connection', 'close');
      send(res, 503, 'Service Unavailable', 'Webhook signature verification is not configured.');
      return;
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > META_WEBHOOK_MAX_BODY_BYTES) {
      reject(req, res, 413, 'body_too_large', 'Request body too large.', { unreadBody: true });
      return;
    }

    readRawBody(req, res, (error?: unknown) => {
      if (error) {
        const status = (error as { status?: number }).status;
        if (status === 413) {
          reject(req, res, 413, 'body_too_large', 'Request body too large.', { unreadBody: true });
        } else if (status === 415) {
          reject(req, res, 415, 'unsupported_encoding', 'Unsupported content encoding.', { unreadBody: true });
        } else {
          reject(req, res, 400, 'unreadable_body', 'Request body could not be read.', { unreadBody: true });
        }
        return;
      }

      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const signatureHeader = req.headers['x-hub-signature-256'];
      const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
      if (body.length === 0 || !verifyMetaWebhookSignature(body, signature, secret)) {
        reject(req, res, 401, signature ? 'invalid_signature' : 'missing_signature', 'Invalid webhook signature.');
        return;
      }

      const verified = req as MetaWebhookIngressRequest;
      verified.rawBody = body;
      verified.metaWebhookSignatureVerified = true;
      next();
    });
  };
}

/**
 * Mounts the webhook ingress pipeline. Must be called before the Nest app is
 * initialised (app.init()/app.listen()), so it runs ahead of the global JSON
 * parser — which then skips the already-read body. Used by main.ts and by the
 * integration-test app factory so both share one request path; the webhook
 * controller fails closed if it was not mounted.
 */
export function configureMetaWebhookIngress(app: INestApplication): void {
  app.use(createMetaWebhookIngressMiddleware(app.get(MetaWebhookAbuseGate)));
}
