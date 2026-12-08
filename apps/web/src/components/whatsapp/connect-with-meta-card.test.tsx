import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EmbeddedSignupAvailability, WhatsAppConnectionSummary } from '@cloudvision/shared';
import {
  ConnectWithMetaCard,
  interpretEmbeddedSignupMessage,
  isAllowedMetaOrigin,
  resetFacebookSdkStateForTests,
} from './connect-with-meta-card';

const mockRefresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh }),
}));

const EXISTING_CONNECTION: WhatsAppConnectionSummary = {
  id: 'connection-1',
  connectionMethod: 'MANUAL',
  status: 'VERIFYING',
  metaBusinessId: null,
  wabaId: 'waba999888777001',
  phoneNumberId: '999888777001122',
  displayPhoneNumber: '+1 555-0100',
  verifiedDisplayName: null,
  qualityRating: null,
  hasAccessToken: true,
  maskedAccessTokenHint: '••••••••ABCD',
  tokenExpiresAt: null,
  webhookSubscriptionStatus: 'PENDING',
  lastMetaApiSuccessAt: null,
  lastWebhookAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const AVAILABILITY: EmbeddedSignupAvailability = {
  available: true,
  appId: 'app-id',
  configId: 'config-id',
  graphApiVersion: 'v21.0',
};

function createFakeFb() {
  return {
    init: vi.fn(),
    login: vi.fn(),
  };
}

function dispatchMetaMessage(origin: string, data: unknown) {
  window.dispatchEvent(
    new MessageEvent('message', {
      origin,
      data: typeof data === 'string' ? data : JSON.stringify(data),
    }),
  );
}

describe('isAllowedMetaOrigin', () => {
  it('allows facebook.com and any *.facebook.com subdomain', () => {
    expect(isAllowedMetaOrigin('https://www.facebook.com')).toBe(true);
    expect(isAllowedMetaOrigin('https://business.facebook.com')).toBe(true);
    expect(isAllowedMetaOrigin('https://facebook.com')).toBe(true);
  });

  it('rejects lookalike domains that merely end with the substring "facebook.com"', () => {
    expect(isAllowedMetaOrigin('https://evil-facebook.com')).toBe(false);
    expect(isAllowedMetaOrigin('https://notfacebook.com.attacker.net')).toBe(false);
  });

  it('rejects a malformed origin without throwing', () => {
    expect(isAllowedMetaOrigin('not-a-url')).toBe(false);
    expect(isAllowedMetaOrigin('')).toBe(false);
  });
});

describe('interpretEmbeddedSignupMessage', () => {
  it('recognizes FINISH via the top-level event field', () => {
    const signal = interpretEmbeddedSignupMessage({
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: { waba_id: 'waba-1', phone_number_id: 'phone-1' },
    });
    expect(signal).toEqual({ kind: 'finish', wabaId: 'waba-1', phoneNumberId: 'phone-1', businessId: undefined, code: undefined });
  });

  it('recognizes FINISH reported only via data.current_step (sessionInfoVersion 3)', () => {
    const signal = interpretEmbeddedSignupMessage({
      type: 'WA_EMBEDDED_SIGNUP',
      data: { current_step: 'FINISH', waba_id: 'waba-2' },
    });
    expect(signal.kind).toBe('finish');
  });

  it('recognizes FINISH_ONLY_WABA (no phone number shared yet) via current_step', () => {
    const signal = interpretEmbeddedSignupMessage({
      type: 'WA_EMBEDDED_SIGNUP',
      data: { current_step: 'FINISH_ONLY_WABA', waba_id: 'waba-3' },
    });
    expect(signal.kind).toBe('finish');
  });

  it('ignores a FINISH-shaped message missing waba_id', () => {
    expect(interpretEmbeddedSignupMessage({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: {} }).kind).toBe('ignore');
  });

  it('recognizes CANCEL via either the event field or current_step', () => {
    expect(interpretEmbeddedSignupMessage({ type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL' }).kind).toBe('cancel');
    expect(interpretEmbeddedSignupMessage({ type: 'WA_EMBEDDED_SIGNUP', data: { current_step: 'CANCEL' } }).kind).toBe('cancel');
  });

  it('recognizes ERROR via either the event field or current_step, carrying an optional message', () => {
    expect(
      interpretEmbeddedSignupMessage({ type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: 'boom' } }),
    ).toEqual({ kind: 'error', message: 'boom' });
    expect(interpretEmbeddedSignupMessage({ type: 'WA_EMBEDDED_SIGNUP', data: { current_step: 'ERROR' } }).kind).toBe('error');
  });

  it('ignores a message of the wrong type, or a null/undefined payload', () => {
    expect(interpretEmbeddedSignupMessage({ type: 'SOMETHING_ELSE' }).kind).toBe('ignore');
    expect(interpretEmbeddedSignupMessage(null).kind).toBe('ignore');
    expect(interpretEmbeddedSignupMessage(undefined).kind).toBe('ignore');
  });
});

describe('ConnectWithMetaCard', () => {
  let fakeFb: ReturnType<typeof createFakeFb>;

  beforeEach(() => {
    fakeFb = createFakeFb();
    vi.stubGlobal('FB', fakeFb as unknown as Window['FB']);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ connection: {} }) }) as Response));
    mockRefresh.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetFacebookSdkStateForTests();
    document.getElementById('facebook-jssdk')?.remove();
  });

  async function openPopup() {
    const user = userEvent.setup();
    render(<ConnectWithMetaCard availability={AVAILABILITY} connection={null} />);
    await user.click(screen.getByRole('button', { name: /connect with meta/i }));
    await waitFor(() => expect(fakeFb.login).toHaveBeenCalled());
  }

  function fbLoginCallback(): (response: { authResponse?: { code?: string } | null }) => void {
    return fakeFb.login.mock.calls[0]![0] as (response: { authResponse?: { code?: string } | null }) => void;
  }

  it('initializes the Facebook SDK with the configured app id and graph API version, then launches FB.login with the configured config id', async () => {
    await openPopup();

    expect(fakeFb.init).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'test-meta-app-id', version: 'v21.0' }),
    );
    expect(fakeFb.login).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        config_id: 'test-meta-config-id',
        response_type: 'code',
        override_default_response_type: true,
      }),
    );
  });

  it('injects the Facebook SDK script when window.FB is not already present', async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ connection: {} }) }) as Response));
    resetFacebookSdkStateForTests();

    const user = userEvent.setup();
    render(<ConnectWithMetaCard availability={AVAILABILITY} connection={null} />);
    await user.click(screen.getByRole('button', { name: /connect with meta/i }));

    await waitFor(() => {
      const script = document.getElementById('facebook-jssdk') as HTMLScriptElement | null;
      expect(script).not.toBeNull();
      expect(script?.src).toBe('https://connect.facebook.net/en_US/sdk.js');
    });
  });

  it('captures the OAuth code from the FB.login callback and includes it in the FINISH submission', async () => {
    await openPopup();

    fbLoginCallback()({ authResponse: { code: 'oauth-code-1' } });

    dispatchMetaMessage('https://business.facebook.com', {
      type: 'WA_EMBEDDED_SIGNUP',
      data: { current_step: 'FINISH', waba_id: 'waba-1', phone_number_id: 'phone-1' },
    });

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/backend/whatsapp/connection/embedded-signup/hosted-complete',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ wabaId: 'waba-1', phoneNumberId: 'phone-1', businessId: undefined, code: 'oauth-code-1' }),
      }),
    );
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });

  it('FINISH event received without a preceding FB.login code still completes the flow (backend fallback token)', async () => {
    await openPopup();

    dispatchMetaMessage('https://www.facebook.com', {
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: { waba_id: 'waba-9', phone_number_id: 'phone-9' },
    });

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/backend/whatsapp/connection/embedded-signup/hosted-complete',
      expect.objectContaining({
        body: JSON.stringify({ wabaId: 'waba-9', phoneNumberId: 'phone-9', businessId: undefined, code: undefined }),
      }),
    );
  });

  it('CANCEL event: returns to idle without calling the backend', async () => {
    await openPopup();

    dispatchMetaMessage('https://business.facebook.com', { type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL' });

    await waitFor(() => expect(screen.getByRole('button', { name: /connect with meta/i })).not.toBeDisabled());
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('ERROR event: shows the reported message and never calls the backend', async () => {
    await openPopup();

    dispatchMetaMessage('https://business.facebook.com', {
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'ERROR',
      data: { error_message: 'This WhatsApp Business Account could not be verified.' },
    });

    expect(await screen.findByText('This WhatsApp Business Account could not be verified.')).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('a malformed (non-JSON) postMessage from an allowed origin is ignored, not thrown', async () => {
    await openPopup();

    expect(() => dispatchMetaMessage('https://business.facebook.com', 'plain text, not JSON')).not.toThrow();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /waiting for meta/i })).toBeDisabled();
  });

  it('a well-formed FINISH payload from a disallowed (non-Facebook) origin is ignored', async () => {
    await openPopup();

    dispatchMetaMessage('https://evil-facebook.com', {
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: { waba_id: 'waba-1' },
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('FB.login reporting no authorization (user closed the Facebook dialog without completing) is treated as a cancel', async () => {
    await openPopup();

    fbLoginCallback()({ authResponse: null });

    await waitFor(() => expect(screen.getByRole('button', { name: /connect with meta/i })).not.toBeDisabled());
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('FB.login reporting no authorization after a FINISH postMessage already submitted does not re-cancel the completed flow', async () => {
    await openPopup();

    dispatchMetaMessage('https://business.facebook.com', {
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: { waba_id: 'waba-1', phone_number_id: 'phone-1' },
    });
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());

    fbLoginCallback()({ authResponse: null });

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('explicit user cancellation via the "Cancel connection" button returns to idle and never calls the backend', async () => {
    await openPopup();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /cancel connection/i }));

    expect(global.fetch).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /connect with meta/i })).not.toBeDisabled();
    expect(screen.queryByRole('button', { name: /cancel connection/i })).not.toBeInTheDocument();
  });

  it('the 10-minute safety timeout fires when Meta never reports completion', async () => {
    vi.useFakeTimers();
    try {
      render(<ConnectWithMetaCard availability={AVAILABILITY} connection={null} />);
      fireEvent.click(screen.getByRole('button', { name: /connect with meta/i }));
      await vi.waitFor(() => expect(fakeFb.login).toHaveBeenCalled());

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1000);

      await vi.waitFor(() => expect(screen.getByText(/timed out waiting for meta/i)).toBeInTheDocument());
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the Facebook SDK failing to load surfaces a clear error and never calls FB.login', async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ connection: {} }) }) as Response));
    resetFacebookSdkStateForTests();

    const user = userEvent.setup();
    render(<ConnectWithMetaCard availability={AVAILABILITY} connection={null} />);
    await user.click(screen.getByRole('button', { name: /connect with meta/i }));

    await waitFor(() => {
      const script = document.getElementById('facebook-jssdk');
      expect(script).not.toBeNull();
    });
    const script = document.getElementById('facebook-jssdk') as HTMLScriptElement;
    script.onerror?.(new Event('error'));

    expect(await screen.findByText(/failed to load meta's sdk/i)).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('renders a disabled, clearly-labeled card when the backend reports Embedded Signup unavailable', () => {
    render(
      <ConnectWithMetaCard
        availability={{ available: false, message: 'Not configured yet. Set META_APP_ID and META_CONFIG_ID.' }}
        connection={null}
      />,
    );

    const button = screen.getByRole('button', { name: /connect with meta/i });
    expect(button).toBeDisabled();
    expect(screen.getByText('Not configured yet. Set META_APP_ID and META_CONFIG_ID.')).toBeInTheDocument();
  });

  it('renders a disabled, clearly-labeled card when the browser build is missing the NEXT_PUBLIC_ Meta env vars', () => {
    vi.stubEnv('NEXT_PUBLIC_META_APP_ID', '');
    vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', '');

    render(<ConnectWithMetaCard availability={AVAILABILITY} connection={null} />);

    const button = screen.getByRole('button', { name: /connect with meta/i });
    expect(button).toBeDisabled();
    expect(screen.getByText(/not configured for this browser build/i)).toBeInTheDocument();
  });

  it('a backend failure on completion surfaces the exact error message returned by the API', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, json: async () => ({ message: 'This WABA has no phone numbers yet.' }) }) as Response),
    );
    await openPopup();

    dispatchMetaMessage('https://business.facebook.com', {
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: { waba_id: 'waba-1', phone_number_id: 'phone-1' },
    });

    expect(await screen.findByText('This WABA has no phone numbers yet.')).toBeInTheDocument();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('a backend failure relabels the button "Retry" instead of "Connect with Meta"', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, json: async () => ({ message: 'This WABA has no phone numbers yet.' }) }) as Response),
    );
    await openPopup();

    dispatchMetaMessage('https://business.facebook.com', {
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: { waba_id: 'waba-1', phone_number_id: 'phone-1' },
    });

    expect(await screen.findByRole('button', { name: /^retry$/i })).toBeInTheDocument();
  });

  it('never renders any input fields — no access token, webhook token, or PIN is ever collected from the customer', async () => {
    await openPopup();
    expect(document.querySelector('input')).toBeNull();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
  });

  it('shows the automated CONNECTING → REGISTERING → SUBSCRIBING → VERIFYING progress sequence while the completion request is in flight, then a brief Connected confirmation before resetting', async () => {
    vi.useFakeTimers();
    try {
      let resolveFetch: (value: Response) => void = () => {};
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })),
      );

      render(<ConnectWithMetaCard availability={AVAILABILITY} connection={null} />);
      fireEvent.click(screen.getByRole('button', { name: /connect with meta/i }));
      await vi.waitFor(() => expect(fakeFb.login).toHaveBeenCalled());

      dispatchMetaMessage('https://business.facebook.com', {
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'FINISH',
        data: { waba_id: 'waba-1', phone_number_id: 'phone-1' },
      });

      await vi.waitFor(() => expect(screen.getByRole('button', { name: /connecting to meta/i })).toBeInTheDocument());

      await vi.advanceTimersByTimeAsync(1200);
      await vi.waitFor(() => expect(screen.getByRole('button', { name: /registering your phone number/i })).toBeInTheDocument());

      await vi.advanceTimersByTimeAsync(1200);
      await vi.waitFor(() => expect(screen.getByRole('button', { name: /subscribing to whatsapp webhooks/i })).toBeInTheDocument());

      await vi.advanceTimersByTimeAsync(1200);
      await vi.waitFor(() => expect(screen.getByRole('button', { name: /verifying your connection/i })).toBeInTheDocument());

      // The step display is purely simulated — it must not advance past
      // VERIFYING no matter how long the backend request takes.
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(screen.getByRole('button', { name: /verifying your connection/i })).toBeInTheDocument());

      resolveFetch({ ok: true, json: async () => ({ connection: {} }) } as Response);
      await vi.waitFor(() => expect(screen.getByRole('button', { name: /^connected/i })).toBeInTheDocument());
      expect(mockRefresh).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1500 + 100);
      await vi.waitFor(() => expect(screen.getByRole('button', { name: /connect with meta/i })).toBeInTheDocument());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ConnectWithMetaCard — existing connection (WhatsApp visibility fix)', () => {
  it('renders the "WhatsApp Connected" status instead of the Connect CTA when a connection already exists', () => {
    render(<ConnectWithMetaCard availability={AVAILABILITY} connection={EXISTING_CONNECTION} />);

    expect(screen.getByText('WhatsApp Connected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connect with meta/i })).not.toBeInTheDocument();
  });

  it('still shows the existing connection status when Embedded Signup is unavailable in this browser build, never the "not configured" message', () => {
    render(
      <ConnectWithMetaCard
        availability={{ available: false, message: 'Not configured yet. Set META_APP_ID and META_CONFIG_ID.' }}
        connection={EXISTING_CONNECTION}
      />,
    );

    expect(screen.getByText('WhatsApp Connected')).toBeInTheDocument();
    expect(screen.queryByText(/not configured for this browser build/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/not configured yet\. set meta_app_id/i)).not.toBeInTheDocument();
  });
});
