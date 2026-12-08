import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  processWebhookEventJob,
  WEBHOOK_PROCESSING_JOB,
  WEBHOOK_PROCESSING_QUEUE_NAME,
} from '../src/webhook-queue';
import { ApiCallbackError } from '../src/api-client';

const EVENT_ID = '3f2b8c1e-6a4d-4e0f-9b7a-2c5d8e1f0a3b';

describe('webhook-queue', () => {
  it("exposes the queue and job names apps/api's WebhookQueueService must match exactly", () => {
    // Literals, not a cross-package import — apps/worker does not depend on
    // apps/api. apps/api's own test asserts the same values from its side.
    expect(WEBHOOK_PROCESSING_QUEUE_NAME).toBe('meta-webhook-processing');
    expect(WEBHOOK_PROCESSING_JOB).toBe('process-webhook-event');
  });

  it('hands the event id to the worker-only execution endpoint and reports its outcome', async () => {
    const callApi = vi.fn().mockResolvedValue({ ok: true, outcome: 'processed' });

    const result = await processWebhookEventJob({ id: 'job-1', data: { webhookEventId: EVENT_ID } }, callApi);

    expect(callApi).toHaveBeenCalledTimes(1);
    // No body: the id in the path is the entire instruction; the API loads
    // the payload from PostgreSQL.
    expect(callApi).toHaveBeenCalledWith(`/internal/webhooks/events/${EVENT_ID}/process`);
    expect(result).toEqual({ webhookEventId: EVENT_ID, outcome: 'processed' });
  });

  it('treats a skipped (already claimed/processed) event as a successful job, not a failure', async () => {
    const callApi = vi.fn().mockResolvedValue({ ok: true, outcome: 'skipped' });
    await expect(
      processWebhookEventJob({ id: 'job-2', data: { webhookEventId: EVENT_ID } }, callApi),
    ).resolves.toEqual({ webhookEventId: EVENT_ID, outcome: 'skipped' });
  });

  it('propagates a callback failure so BullMQ re-delivers the job', async () => {
    const callApi = vi.fn().mockRejectedValue(new ApiCallbackError('Callback failed with status 503.', 503));
    await expect(
      processWebhookEventJob({ id: 'job-3', data: { webhookEventId: EVENT_ID } }, callApi),
    ).rejects.toBeInstanceOf(ApiCallbackError);
  });

  it.each([
    ['missing data', undefined],
    ['missing id', {}],
    ['non-uuid id', { webhookEventId: '../../campaigns/sweep' }],
    ['numeric id', { webhookEventId: 42 }],
  ])('discards a malformed job permanently (%s) without calling the API', async (_label, data) => {
    const callApi = vi.fn();
    await expect(
      processWebhookEventJob({ id: 'job-bad', data: data as never }, callApi),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(callApi).not.toHaveBeenCalled();
  });
});
