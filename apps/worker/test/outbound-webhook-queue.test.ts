import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  OUTBOUND_WEBHOOK_JOB,
  OUTBOUND_WEBHOOK_QUEUE_NAME,
  OUTBOUND_WEBHOOK_SWEEP_JOB,
  processOutboundWebhookJob,
} from '../src/outbound-webhook-queue';
import { ApiCallbackError } from '../src/api-client';

const DELIVERY_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

describe('outbound-webhook-queue', () => {
  it("exposes the queue and job names apps/api's OutboundWebhookQueueService must match exactly", () => {
    expect(OUTBOUND_WEBHOOK_QUEUE_NAME).toBe('outbound-webhook-delivery');
    expect(OUTBOUND_WEBHOOK_JOB).toBe('deliver-outbound-webhook');
    expect(OUTBOUND_WEBHOOK_SWEEP_JOB).toBe('outbound-webhook-sweep');
  });

  it('hands only the delivery id to the worker-only attempt endpoint and reports the outcome', async () => {
    const callApi = vi.fn().mockResolvedValue({ ok: true, outcome: 'retrying' });
    const result = await processOutboundWebhookJob({ id: 'job-1', data: { deliveryId: DELIVERY_ID } }, callApi);
    expect(callApi).toHaveBeenCalledWith(`/internal/outbound-webhooks/deliveries/${DELIVERY_ID}/attempt`);
    expect(result).toEqual({ deliveryId: DELIVERY_ID, outcome: 'retrying' });
  });

  it('propagates a callback failure so BullMQ re-delivers the job', async () => {
    const callApi = vi.fn().mockRejectedValue(new ApiCallbackError('Callback failed with status 503.', 503));
    await expect(
      processOutboundWebhookJob({ id: 'job-2', data: { deliveryId: DELIVERY_ID } }, callApi),
    ).rejects.toBeInstanceOf(ApiCallbackError);
  });

  it.each([
    ['missing data', undefined],
    ['missing id', {}],
    ['path traversal', { deliveryId: '../../campaigns/sweep' }],
    ['numeric id', { deliveryId: 42 }],
  ])('discards a malformed job permanently (%s) without calling the API', async (_label, data) => {
    const callApi = vi.fn();
    await expect(
      processOutboundWebhookJob({ id: 'job-bad', data: data as never }, callApi),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(callApi).not.toHaveBeenCalled();
  });
});
