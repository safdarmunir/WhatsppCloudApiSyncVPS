import { ConflictException } from '@nestjs/common';
import { MetaApiError, isRetryableMetaError, metaRetryAfterSeconds } from './meta-graph-client';

/**
 * Carries Meta's retry classification across the send-service boundary.
 *
 * `InboxService` and `TemplatesService` translate a failed Meta call into a
 * `ConflictException` so every HTTP caller sees the same 409 it always has.
 * That translation used to keep only the message text, which threw away the
 * one fact an internal caller needs: whether the failure was Meta being
 * momentarily unavailable (429/408/5xx) or the request being wrong (a normal
 * 4xx). The automation engine then had to treat every send failure as
 * permanent.
 *
 * This subclass keeps the wire format byte-identical — it is still a
 * `ConflictException` constructed with the same safe string, so the HTTP body
 * and status are unchanged, and `instanceof ConflictException` still holds
 * for the public API's existing mapping — while attaching the classification
 * as a property that never reaches a response body.
 *
 * Nothing here carries a token, a request payload or any Meta secret: only a
 * status code, an error subcode, a boolean and a delay.
 */
export interface MetaSendFailureDetails {
  /** Meta's HTTP status, or null when the failure was not a Meta API error. */
  metaStatusCode: number | null;
  /** Meta's `error.error_subcode`, when it sent one. */
  metaErrorSubcode: number | null;
  /** True for 429/408/5xx and for unknown (non-Meta) faults. */
  retryable: boolean;
  /** Meta's documented backoff hint, when it sends one. */
  retryAfterSeconds: number | null;
}

export class MetaSendFailedException extends ConflictException {
  public constructor(
    message: string,
    public readonly meta: MetaSendFailureDetails,
  ) {
    // Deliberately the plain string form: the response body stays
    // { statusCode: 409, message, error: 'Conflict' }, exactly as before.
    super(message);
    this.name = 'MetaSendFailedException';
  }
}

/**
 * Builds the exception a send path should throw when Meta refuses or cannot
 * be reached. `safeMessage` is the customer-visible text the caller already
 * derived; the classification comes from the single shared classifier
 * (`isRetryableMetaError`), never from a second copy of the rules.
 */
export function metaSendFailure(error: unknown, safeMessage: string): MetaSendFailedException {
  const metaError = error instanceof MetaApiError ? error : null;
  return new MetaSendFailedException(safeMessage, {
    metaStatusCode: metaError?.statusCode ?? null,
    metaErrorSubcode: metaError?.errorSubcode ?? null,
    retryable: isRetryableMetaError(error),
    retryAfterSeconds: metaRetryAfterSeconds(error),
  });
}

/** Whether a failure thrown by a send service is worth attempting again. */
export function isRetryableSendFailure(error: unknown): boolean {
  return error instanceof MetaSendFailedException && error.meta.retryable;
}

/** Meta's backoff hint in milliseconds, or null to use the caller's own schedule. */
export function sendFailureRetryAfterMs(error: unknown): number | null {
  if (!(error instanceof MetaSendFailedException)) return null;
  const seconds = error.meta.retryAfterSeconds;
  return seconds === null ? null : seconds * 1000;
}
