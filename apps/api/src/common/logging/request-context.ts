import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request context carried implicitly through the whole async call tree,
 * so any log line emitted while handling a request can be correlated back to
 * it without every service having to accept and forward a logger.
 *
 * Deliberately holds identifiers ONLY. Nothing here may ever carry a header,
 * cookie, body, token or message content — this object is serialised into
 * every log line.
 */
export interface RequestContext {
  /** Correlation id: the inbound X-Request-Id when present, else a fresh one. */
  requestId: string;
  method: string;
  /** Route path with dynamic segments intact (never the query string, which can carry ids). */
  path: string;
  /** Populated by SessionGuard once the actor is resolved. */
  userId?: string;
  organizationId?: string;
  companyId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/**
 * Enriches the active context in place. Used by SessionGuard to attach the
 * authenticated actor once it is known, so log lines emitted later in the
 * same request carry it. A no-op outside a request (e.g. a worker sweep).
 */
export function enrichRequestContext(fields: Partial<Omit<RequestContext, 'requestId'>>): void {
  const current = storage.getStore();
  if (!current) return;
  Object.assign(current, fields);
}
