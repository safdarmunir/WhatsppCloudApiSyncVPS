import { z } from 'zod';

/**
 * Every queued job must carry this envelope so a worker can never process a
 * payload without knowing which tenant it belongs to. No business
 * processors are registered against real events yet in Milestone 1 (see
 * docs/AUDIT_AND_BUILD_PLAN.md §3.1) — this schema exists so the shape is
 * fixed before the first real producer is added.
 */
export const tenantJobEnvelopeSchema = z.object({
  organizationId: z.string().uuid(),
  companyId: z.string().uuid(),
  eventId: z.string().uuid(),
  eventType: z.string().min(1),
  actorUserId: z.string().uuid().nullable(),
  occurredAt: z.string().datetime(),
  payload: z.record(z.unknown()),
});

export type TenantJobEnvelope = z.infer<typeof tenantJobEnvelopeSchema>;
