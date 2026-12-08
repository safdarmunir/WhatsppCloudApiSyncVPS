import { createHash, randomUUID } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { IDEMPOTENCY_KEY_PATTERN } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { PublicApiError, type ApiClient } from './api-key.guard';

export interface IdempotencyResolution {
  /** The Message.clientRequestId this request sends under. */
  clientRequestId: string;
  idempotent: boolean;
}

/** JSON with object keys sorted recursively — a stable fingerprint input. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Public API idempotency, durable in PostgreSQL.
 *
 * The first request with an Idempotency-Key records the operation, a SHA-256
 * fingerprint of its normalized payload, and a fresh clientRequestId. Every
 * later request with that key in the same workspace gets the same
 * clientRequestId back — which the existing send paths already treat as "this
 * message was already sent, return it" (unique per workspace), so a retry can
 * never reach Meta twice. A different operation or payload under the same key
 * is rejected with 409 instead of silently returning an unrelated message.
 */
@Injectable()
export class IdempotencyService {
  public constructor(private readonly prisma: PrismaService) {}

  public async resolve(
    client: ApiClient,
    operation: string,
    idempotencyKey: string | undefined,
    normalizedRequest: unknown,
  ): Promise<IdempotencyResolution> {
    if (idempotencyKey === undefined) {
      return { clientRequestId: randomUUID(), idempotent: false };
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      throw new PublicApiError(
        HttpStatus.BAD_REQUEST,
        'invalid_idempotency_key',
        'Idempotency-Key must be 1–255 visible ASCII characters (a UUID is recommended).',
      );
    }

    const requestHash = createHash('sha256').update(canonicalJson({ operation, request: normalizedRequest })).digest('hex');
    const scope = { organizationId: client.organizationId, companyId: client.companyId };

    // INSERT ... ON CONFLICT DO NOTHING: concurrent first requests with the
    // same key converge on whichever row committed first.
    await this.prisma.apiIdempotencyKey.createMany({
      data: [{ ...scope, apiKeyId: client.apiKeyId, idempotencyKey, operation, requestHash, clientRequestId: randomUUID() }],
      skipDuplicates: true,
    });
    const record = await this.prisma.apiIdempotencyKey.findUniqueOrThrow({
      where: { organizationId_companyId_idempotencyKey: { ...scope, idempotencyKey } },
    });

    if (record.operation !== operation || record.requestHash !== requestHash) {
      throw new PublicApiError(
        HttpStatus.CONFLICT,
        'idempotency_key_reused',
        'This Idempotency-Key was already used with a different request. Use a new key for a different message.',
      );
    }
    return { clientRequestId: record.clientRequestId, idempotent: true };
  }
}
