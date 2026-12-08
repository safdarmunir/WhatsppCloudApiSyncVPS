import type { MessageSummary } from '@cloudvision/shared/messaging';
import { computeMessageAnimationState, createInitialMessageAnimationState } from '../../src/lib/message-animation';

function message(id: string, overrides: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id,
    conversationId: 'conv-1',
    direction: 'INBOUND',
    type: 'TEXT',
    status: 'RECEIVED',
    body: `body-${id}`,
    templateName: null,
    metaMessageId: null,
    safeErrorMessage: null,
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    createdAt: '2026-08-07T10:00:00.000Z',
    ...overrides,
  };
}

describe('computeMessageAnimationState', () => {
  it('marks the very first batch as seen without flagging any of it as new', () => {
    const initial = createInitialMessageAnimationState();
    const firstBatch = [message('m1'), message('m2'), message('m3')];

    const result = computeMessageAnimationState(initial, firstBatch);

    expect(result.newMessageIds.size).toBe(0);
    expect(result.seenMessageIds.has('m1')).toBe(true);
    expect(result.seenMessageIds.has('m2')).toBe(true);
    expect(result.seenMessageIds.has('m3')).toBe(true);
    expect(result.initialized).toBe(true);
  });

  it('flags only ids added after the first batch as new', () => {
    const initial = createInitialMessageAnimationState();
    const afterFirstLoad = computeMessageAnimationState(initial, [message('m1'), message('m2')]);

    const afterNewMessage = computeMessageAnimationState(afterFirstLoad, [
      message('m1'),
      message('m2'),
      message('m3'),
    ]);

    expect(afterNewMessage.newMessageIds).toEqual(new Set(['m3']));
    expect(afterNewMessage.seenMessageIds.has('m3')).toBe(true);
  });

  it('never re-flags a message that has already been seen, even if the list re-shrinks and re-grows around it', () => {
    const initial = createInitialMessageAnimationState();
    const afterFirstLoad = computeMessageAnimationState(initial, [message('m1')]);
    const afterNewMessage = computeMessageAnimationState(afterFirstLoad, [message('m1'), message('m2')]);

    // Same ids reappearing later (e.g. a poll returning the identical set,
    // or the same message re-rendered after FlatList virtualizes it away
    // and back) must never be re-flagged as new.
    const afterUnrelatedChange = computeMessageAnimationState(afterNewMessage, [
      message('m1'),
      message('m2'),
      message('m3'),
    ]);

    expect(afterUnrelatedChange.newMessageIds).toEqual(new Set(['m3']));
  });

  it('treats an id swap (optimistic id replaced by the real server id) as a new id', () => {
    // This documents the known, narrow edge case: useSendReply's onSuccess
    // deliberately keeps the *local* id stable across the optimistic ->
    // confirmed swap specifically so this function never sees a swap at
    // all for messages sent through this screen's own composer.
    const initial = createInitialMessageAnimationState();
    const afterFirstLoad = computeMessageAnimationState(initial, [message('m1')]);
    const afterOptimisticAdd = computeMessageAnimationState(afterFirstLoad, [
      message('m1'),
      message('optimistic-abc'),
    ]);

    const afterIdSwap = computeMessageAnimationState(afterOptimisticAdd, [message('m1'), message('real-id')]);

    expect(afterIdSwap.newMessageIds).toEqual(new Set(['real-id']));
  });

  it('is a no-op call for an identical message list (same ids, called again)', () => {
    const initial = createInitialMessageAnimationState();
    const afterFirstLoad = computeMessageAnimationState(initial, [message('m1'), message('m2')]);

    const afterSameList = computeMessageAnimationState(afterFirstLoad, [message('m1'), message('m2')]);

    expect(afterSameList.newMessageIds.size).toBe(0);
  });
});
