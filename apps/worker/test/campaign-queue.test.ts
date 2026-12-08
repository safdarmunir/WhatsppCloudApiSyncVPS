import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { CAMPAIGN_QUEUE_NAME, processCampaignTick } from '../src/campaign-queue';
import { ApiCallbackError } from '../src/api-client';

describe('campaign-queue', () => {
  it('exposes the queue name apps/api\'s CampaignQueueService must match exactly', () => {
    // Kept as a literal (not a cross-package import — apps/worker does not
    // depend on apps/api) so this test fails loudly if either side's
    // constant ever drifts. See both files' own doc comments for the same
    // "must match exactly" contract.
    expect(CAMPAIGN_QUEUE_NAME).toBe('campaign-dispatch');
  });

  it('forwards the tick identity (campaign, generation, position) to the API tick callback', async () => {
    const callApi = vi.fn().mockResolvedValue({ ok: true });
    await processCampaignTick(
      { id: 'campaign-tick_x', data: { campaignId: 'c-1', dispatchRunId: 'r-1', sequence: 3 } },
      callApi,
    );
    expect(callApi).toHaveBeenCalledWith('/internal/campaigns/c-1/tick', { dispatchRunId: 'r-1', sequence: 3 });
  });

  it('fails the job when the API cannot queue the next tick (503), so BullMQ records and retries it', async () => {
    const callApi = vi.fn().mockRejectedValue(new ApiCallbackError('Callback failed with status 503.', 503));
    await expect(
      processCampaignTick({ id: 'j', data: { campaignId: 'c-1', dispatchRunId: 'r-1', sequence: 0 } }, callApi),
    ).rejects.toBeInstanceOf(ApiCallbackError);
  });

  it('discards a tick with no campaignId permanently, without calling the API', async () => {
    const callApi = vi.fn();
    await expect(processCampaignTick({ id: 'j', data: {} as never }, callApi)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(callApi).not.toHaveBeenCalled();
  });
});
