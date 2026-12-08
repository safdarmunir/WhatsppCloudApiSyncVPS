import type { ConversationSummary } from '@cloudvision/shared/messaging';
import { withReadOverlay } from '../../src/lib/read-overlay';

function conversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 'conv-1',
    contactId: 'c1',
    contactWaId: '+15551230001',
    contactDisplayName: 'Ada Lovelace',
    status: 'OPEN',
    unreadCount: 3,
    lastInboundAt: '2026-08-07T10:00:00.000Z',
    lastMessageAt: '2026-08-07T10:00:00.000Z',
    customerServiceWindowOpen: true,
    archivedAt: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('withReadOverlay', () => {
  it('leaves unreadCount untouched when there is no read marker for the conversation', () => {
    const [result] = withReadOverlay([conversation()], {});
    expect(result!.unreadCount).toBe(3);
  });

  it('zeroes unreadCount once the conversation was marked read at-or-after its lastMessageAt', () => {
    const conv = conversation({ lastMessageAt: '2026-08-07T10:00:00.000Z' });
    const [result] = withReadOverlay([conv], { 'conv-1': '2026-08-07T10:00:00.000Z' });
    expect(result!.unreadCount).toBe(0);
  });

  it('un-hides unreadCount again once a newer message arrives after the marker', () => {
    const conv = conversation({ lastMessageAt: '2026-08-07T12:00:00.000Z', unreadCount: 1 });
    const [result] = withReadOverlay([conv], { 'conv-1': '2026-08-07T10:00:00.000Z' });
    expect(result!.unreadCount).toBe(1);
  });

  it('treats a null lastMessageAt as always covered by any marker', () => {
    const conv = conversation({ lastMessageAt: null });
    const [result] = withReadOverlay([conv], { 'conv-1': '2026-08-07T10:00:00.000Z' });
    expect(result!.unreadCount).toBe(0);
  });

  it('does not mutate the input array or its objects', () => {
    const input = [conversation({ lastMessageAt: '2026-08-07T10:00:00.000Z' })];
    const result = withReadOverlay(input, { 'conv-1': '2026-08-07T10:00:00.000Z' });
    expect(result).not.toBe(input);
    expect(input[0]!.unreadCount).toBe(3);
  });

  it('returns the same array reference when nothing changes (no unnecessary re-renders downstream)', () => {
    const input = [conversation({ unreadCount: 0 })];
    const result = withReadOverlay(input, {});
    expect(result).toBe(input);
  });
});
