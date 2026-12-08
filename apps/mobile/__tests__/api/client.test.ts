import { apiRequest, ApiError, resetApiClientForTests, setAuthToken, setUnauthorizedHandler } from '../../src/api/client';

function mockFetchOnce(status: number, body: unknown, headers: Record<string, string> = {}) {
  return jest.fn().mockResolvedValue({
    status,
    ok: status >= 200 && status < 300,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    headers: { get: (key: string) => headers[key] },
  });
}

describe('apiRequest', () => {
  beforeEach(() => {
    resetApiClientForTests();
    globalThis.fetch = mockFetchOnce(200, { ok: true });
  });

  it('sends the X-Client-Type: mobile header on every request', async () => {
    await apiRequest('/auth/me');
    const [, init] = (globalThis.fetch as jest.Mock).mock.calls[0];
    expect(init.headers['X-Client-Type']).toBe('mobile');
  });

  it('does not attach an Authorization header when no token is set', async () => {
    await apiRequest('/auth/me');
    const [, init] = (globalThis.fetch as jest.Mock).mock.calls[0];
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('attaches Authorization: Bearer <token> once a token is set', async () => {
    setAuthToken('abc123');
    await apiRequest('/auth/me');
    const [, init] = (globalThis.fetch as jest.Mock).mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer abc123');
  });

  it('builds query strings, skipping undefined values', async () => {
    await apiRequest('/contacts', { query: { search: 'ana', page: 2, groupId: undefined } });
    const [url] = (globalThis.fetch as jest.Mock).mock.calls[0];
    expect(url).toContain('/contacts?');
    expect(url).toContain('search=ana');
    expect(url).toContain('page=2');
    expect(url).not.toContain('groupId');
  });

  it('resolves with the parsed JSON body on success', async () => {
    globalThis.fetch = mockFetchOnce(200, { hello: 'world' });
    const result = await apiRequest<{ hello: string }>('/whatever');
    expect(result).toEqual({ hello: 'world' });
  });

  it('throws ApiError with the server message on a non-2xx response', async () => {
    globalThis.fetch = mockFetchOnce(400, { message: 'Invalid email or password.' });
    await expect(apiRequest('/auth/login', { method: 'POST' })).rejects.toMatchObject({
      status: 400,
      message: 'Invalid email or password.',
    });
  });

  it('joins an array of zod issue messages into one string', async () => {
    globalThis.fetch = mockFetchOnce(400, { message: ['Field A is required.', 'Field B is invalid.'] });
    await expect(apiRequest('/x')).rejects.toMatchObject({
      message: 'Field A is required. Field B is invalid.',
    });
  });

  it('produces a network ApiError (status 0) when fetch itself throws', async () => {
    globalThis.fetch = jest.fn().mockRejectedValue(new Error('Network request failed'));
    await expect(apiRequest('/x')).rejects.toMatchObject({ status: 0 });
  });

  it('calls the unauthorized handler exactly once across parallel 401s', async () => {
    globalThis.fetch = mockFetchOnce(401, { message: 'Not authenticated.' });
    const handler = jest.fn();
    setUnauthorizedHandler(handler);

    await Promise.allSettled([apiRequest('/a'), apiRequest('/b'), apiRequest('/c')]);

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not call the unauthorized handler when skipUnauthorizedHandler is set', async () => {
    globalThis.fetch = mockFetchOnce(401, { message: 'Not authenticated.' });
    const handler = jest.fn();
    setUnauthorizedHandler(handler);

    await expect(apiRequest('/auth/me', { skipUnauthorizedHandler: true })).rejects.toBeInstanceOf(ApiError);
    expect(handler).not.toHaveBeenCalled();
  });

  it('re-arms the unauthorized handler once a new token is set (new session)', async () => {
    globalThis.fetch = mockFetchOnce(401, {});
    const handler = jest.fn();
    setUnauthorizedHandler(handler);

    await Promise.allSettled([apiRequest('/a')]);
    expect(handler).toHaveBeenCalledTimes(1);

    setAuthToken('a-fresh-token');
    await Promise.allSettled([apiRequest('/b')]);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});
