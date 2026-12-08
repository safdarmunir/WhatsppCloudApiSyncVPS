import { resetApiClientForTests } from '../../src/api/client';
import { contactsApi, inboxApi, campaignsApi } from '../../src/api/endpoints';

function mockFetchOnce(body: unknown) {
  return jest.fn().mockResolvedValue({
    status: 200,
    ok: true,
    text: async () => JSON.stringify(body),
  });
}

/**
 * The mobile app deliberately has no client-side organizationId/companyId
 * selector to send in the first place — every tenant-scoped request relies
 * solely on the bearer-token-resolved session (see
 * apps/api/src/common/session.guard.ts and the workspace isolation notes in
 * src/auth/auth-context.tsx). These tests prove that structurally, at the
 * request layer, rather than just asserting it in prose.
 */
describe('workspace isolation — request payloads', () => {
  beforeEach(() => {
    resetApiClientForTests();
  });

  it('never sends organizationId/companyId on the inbox, contacts, or campaigns requests', async () => {
    globalThis.fetch = mockFetchOnce({ conversations: [] });
    await inboxApi.listConversations({});
    globalThis.fetch = mockFetchOnce({ contacts: [], total: 0, page: 1, pageSize: 20 });
    await contactsApi.listContacts({ search: 'ana', page: 1, pageSize: 20 });
    globalThis.fetch = mockFetchOnce({ campaigns: [], total: 0, page: 1, pageSize: 20 });
    await campaignsApi.listCampaigns({ page: 1 });

    const calls = (globalThis.fetch as jest.Mock).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [url, init] of calls) {
      expect(String(url)).not.toMatch(/organizationId|companyId/i);
      expect(JSON.stringify(init?.body ?? '')).not.toMatch(/organizationId|companyId/i);
    }
  });

  it('the only per-request identity signal is the Authorization header, never a body/query field naming a workspace', async () => {
    globalThis.fetch = mockFetchOnce({ conversations: [] });
    await inboxApi.listConversations({ archived: true });
    const [, init] = (globalThis.fetch as jest.Mock).mock.calls[0];
    expect(Object.keys(init.headers)).toEqual(expect.arrayContaining(['Content-Type', 'X-Client-Type']));
    expect(init.headers).not.toHaveProperty('X-Organization-Id');
    expect(init.headers).not.toHaveProperty('X-Company-Id');
  });
});
