'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@cloudvision/ui';
import type { EmbeddedSignupAvailability, WhatsAppConnectionSummary } from '@cloudvision/shared';

export interface ConnectWithMetaCardProps {
  availability: EmbeddedSignupAvailability;
  /**
   * The workspace's existing connection, if any — only ever passed by the
   * admin/owner-only render path (see settings/integrations/whatsapp/
   * page.tsx). Whether Embedded Signup is available in *this browser
   * build* (NEXT_PUBLIC_META_APP_ID/NEXT_PUBLIC_META_EMBEDDED_SIGNUP_
   * CONFIG_ID) is a separate concern from whether a connection already
   * exists — this card must never conflate the two, or an already-working
   * connection reads as "not configured."
   */
  connection: WhatsAppConnectionSummary | null;
}

function connectionStatusBadgeVariant(status: WhatsAppConnectionSummary['status']): 'success' | 'danger' | 'warning' {
  if (status === 'CONNECTED') return 'success';
  if (status === 'ERROR' || status === 'SUBSCRIPTION_FAILED' || status === 'TOKEN_EXPIRED') return 'danger';
  return 'warning';
}

interface EmbeddedSignupMessage {
  type?: string;
  event?: string;
  data?: {
    phone_number_id?: string;
    waba_id?: string;
    business_id?: string;
    /** Not part of Meta's documented session payload for this flow, but
     * accepted defensively — see completeHostedEmbeddedSignup. */
    code?: string;
    /**
     * Meta's `sessionInfoVersion: '3'` payload reports the completion
     * signal here rather than — or in addition to — the top-level `event`
     * field. See interpretEmbeddedSignupMessage below, which checks both.
     */
    current_step?: string;
    error_message?: string;
  };
}

/**
 * Mirrors the backend's automated completion sequence
 * (WhatsAppConnectionService.completeHostedEmbeddedSignup: register the
 * phone number with a generated PIN → subscribe WABA webhooks → verify the
 * connection → mark CONNECTED). The whole sequence happens server-side
 * within a single request, so these intermediate steps are shown as a
 * simulated progression while that request is in flight (see
 * AUTOMATION_STEP_INTERVAL_MS below) and reconciled to the real outcome —
 * CONNECTED or an exact FAILED message — the moment the response arrives.
 */
const AUTOMATION_STEPS = ['CONNECTING', 'REGISTERING', 'SUBSCRIBING', 'VERIFYING'] as const;
type AutomationStep = (typeof AUTOMATION_STEPS)[number];

const AUTOMATION_STEP_LABELS: Record<AutomationStep, string> = {
  CONNECTING: 'Connecting to Meta…',
  REGISTERING: 'Registering your phone number…',
  SUBSCRIBING: 'Subscribing to WhatsApp webhooks…',
  VERIFYING: 'Verifying your connection…',
};

const AUTOMATION_STEP_INTERVAL_MS = 1200;
/** How long the "Connected" confirmation stays visible before this card quietly resets to idle. */
const CONNECTED_DISPLAY_MS = 1500;

type FlowState =
  | { kind: 'idle' }
  | { kind: 'opening' }
  | { kind: 'waiting' }
  | { kind: 'submitting'; step: AutomationStep }
  | { kind: 'connected' }
  | { kind: 'error'; message: string };

/**
 * Last-resort fallback only. The Facebook JS SDK's `FB.login` callback
 * reliably fires once the user closes or completes its popup (unlike the
 * raw `window.open()` + `popup.closed` polling this flow used previously,
 * which broke under Meta's Cross-Origin-Opener-Policy). This timeout exists
 * only in case that callback — or the WA_EMBEDDED_SIGNUP postMessage — never
 * arrives at all.
 */
const POPUP_SAFETY_TIMEOUT_MS = 10 * 60 * 1000;
const FINISH_STEPS = new Set(['FINISH', 'FINISH_ONLY_WABA']);

const FACEBOOK_SDK_SRC = 'https://connect.facebook.net/en_US/sdk.js';
const FACEBOOK_SDK_SCRIPT_ID = 'facebook-jssdk';

/**
 * Only ever logs non-secret identifiers (waba/phone/business ids, booleans,
 * short status strings) — never the OAuth `code` or any derived token. Every
 * call site below is responsible for not passing those in; kept as a plain
 * console wrapper (not a dependency) so it works identically in dev and
 * production builds.
 */
function logSignup(level: 'info' | 'warn', message: string, details?: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console[level](`[ConnectWithMeta] ${message}`, details ?? '');
}

/**
 * Meta serves this flow from several facebook.com subdomains depending on
 * region/session. A naive `origin.endsWith('facebook.com')` check is
 * exploitable — `"https://evil-facebook.com".endsWith('facebook.com')` is
 * also `true` — so this parses the origin and requires the hostname to be
 * exactly `facebook.com` or end with the literal `.facebook.com` suffix
 * (dot included), which a lookalike domain can never satisfy.
 */
export function isAllowedMetaOrigin(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return hostname === 'facebook.com' || hostname.endsWith('.facebook.com');
  } catch {
    return false;
  }
}

export type EmbeddedSignupSignal =
  | { kind: 'finish'; wabaId: string; phoneNumberId?: string; businessId?: string; code?: string }
  | { kind: 'cancel' }
  | { kind: 'error'; message?: string }
  | { kind: 'ignore' };

/**
 * Pure classification of one already-JSON-parsed Meta postMessage payload —
 * kept separate from the event listener so the FINISH/CANCEL/ERROR
 * detection logic is directly unit-testable without simulating real DOM
 * MessageEvents.
 */
export function interpretEmbeddedSignupMessage(parsed: EmbeddedSignupMessage | null | undefined): EmbeddedSignupSignal {
  if (!parsed || parsed.type !== 'WA_EMBEDDED_SIGNUP') return { kind: 'ignore' };

  const step = parsed.data?.current_step;
  const isFinish = Boolean(parsed.event?.startsWith('FINISH')) || (step !== undefined && FINISH_STEPS.has(step));
  const isCancel = parsed.event === 'CANCEL' || step === 'CANCEL';
  const isError = parsed.event === 'ERROR' || step === 'ERROR';

  if (isFinish && parsed.data?.waba_id) {
    return {
      kind: 'finish',
      wabaId: parsed.data.waba_id,
      phoneNumberId: parsed.data.phone_number_id,
      businessId: parsed.data.business_id,
      code: parsed.data.code,
    };
  }
  if (isCancel) return { kind: 'cancel' };
  if (isError) return { kind: 'error', message: parsed.data?.error_message };
  return { kind: 'ignore' };
}

interface FacebookLoginAuthResponse {
  code?: string;
  accessToken?: string;
  userID?: string;
}

interface FacebookLoginResponse {
  status?: 'connected' | 'not_authorized' | 'unknown';
  authResponse?: FacebookLoginAuthResponse | null;
}

interface FacebookSdk {
  init(params: { appId: string; autoLogAppEvents?: boolean; xfbml?: boolean; version: string }): void;
  login(callback: (response: FacebookLoginResponse) => void, options?: Record<string, unknown>): void;
}

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

/**
 * Client-safe Meta identifiers, inlined into the bundle at `next build` time
 * (must stay literal `process.env.NEXT_PUBLIC_*` expressions for Next's
 * compiler to replace them). apps/api independently validates its own
 * server-side copies (META_APP_ID/META_CONFIG_ID) before it will exchange a
 * code or accept a completion — see WhatsAppConnectionService — the two
 * must reference the same Meta App/Embedded Signup configuration for the
 * code this SDK produces to be exchangeable server-side.
 */
function getMetaSdkConfig(): { appId?: string; configId?: string; graphApiVersion: string } {
  return {
    appId: process.env.NEXT_PUBLIC_META_APP_ID,
    configId: process.env.NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID,
    graphApiVersion: process.env.NEXT_PUBLIC_META_GRAPH_API_VERSION || 'v21.0',
  };
}

let sdkLoadPromise: Promise<void> | null = null;

/**
 * Loads and initializes the Facebook JS SDK exactly once per page load,
 * reusing an in-flight or already-resolved load across repeated calls (e.g.
 * a retry after a failed first attempt). Resolves immediately, without
 * touching the DOM, if `window.FB` is already present (also the path every
 * component test takes, by pre-seeding `window.FB` with a fake).
 */
function loadFacebookSdk(appId: string, version: string): Promise<void> {
  if (window.FB) {
    window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version });
    return Promise.resolve();
  }
  if (sdkLoadPromise) return sdkLoadPromise;

  sdkLoadPromise = new Promise<void>((resolve, reject) => {
    window.fbAsyncInit = () => {
      if (!window.FB) {
        reject(new Error('Facebook SDK loaded but window.FB is unavailable.'));
        return;
      }
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version });
      resolve();
    };

    if (document.getElementById(FACEBOOK_SDK_SCRIPT_ID)) return;

    const script = document.createElement('script');
    script.id = FACEBOOK_SDK_SCRIPT_ID;
    script.src = FACEBOOK_SDK_SRC;
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      sdkLoadPromise = null;
      reject(new Error("Failed to load Meta's SDK. Check your connection and try again."));
    };
    document.body.appendChild(script);
  });

  return sdkLoadPromise;
}

/** Test-only escape hatch to reset the cached SDK load promise between tests. */
export function resetFacebookSdkStateForTests(): void {
  sdkLoadPromise = null;
}

/**
 * Launches WhatsApp Embedded Signup via the official Facebook JS SDK:
 * `FB.login` with `config_id` opens Meta's own managed popup showing the
 * Embedded Signup UI. Two completion signals are combined: the OAuth `code`
 * from `FB.login`'s callback (`response.authResponse.code`), and the
 * `WABA id`/`phone number id` from the `WA_EMBEDDED_SIGNUP` postMessage
 * Meta's popup sends to this window while still open. Either can arrive
 * first — completion is submitted as soon as a FINISH postMessage carries a
 * `wabaId`, using whatever `code` has been captured by then (the backend
 * tolerates a missing code via its own platform-level fallback token — see
 * WhatsAppConnectionService.completeHostedEmbeddedSignup). Because the SDK
 * manages its own popup, its login callback — unlike raw `window.open()` —
 * reliably fires when the user closes it without completing, so that alone
 * is enough to detect a cancel; no `popup.closed` polling is used anywhere
 * in this component.
 */
export function ConnectWithMetaCard({ availability, connection }: ConnectWithMetaCardProps) {
  const router = useRouter();
  const [state, setState] = React.useState<FlowState>({ kind: 'idle' });
  const submittedRef = React.useRef(false);
  const codeRef = React.useRef<string | undefined>(undefined);
  const timeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const stepIntervalRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  const connectedTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const { appId, configId, graphApiVersion } = getMetaSdkConfig();
  const clientConfigured = Boolean(appId && configId);

  const clearTimers = React.useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    if (stepIntervalRef.current) {
      clearInterval(stepIntervalRef.current);
      stepIntervalRef.current = null;
    }
    if (connectedTimeoutRef.current) {
      clearTimeout(connectedTimeoutRef.current);
      connectedTimeoutRef.current = null;
    }
  }, []);

  /** Tears down timers and lands on a final state — used for every exit path (success, cancel, error, timeout). */
  const settle = React.useCallback(
    (next: FlowState) => {
      clearTimers();
      submittedRef.current = false;
      codeRef.current = undefined;
      setState(next);
    },
    [clearTimers],
  );

  const submit = React.useCallback(
    async (data: { wabaId: string; phoneNumberId?: string; businessId?: string; code?: string }) => {
      if (submittedRef.current) return;
      submittedRef.current = true;
      clearTimers();

      // The real register→subscribe→verify sequence runs server-side
      // within this one request (see WhatsAppConnectionService
      // .completeHostedEmbeddedSignup) — this interval only advances the
      // *displayed* step on a fixed cadence while it's in flight, then gets
      // torn down and reconciled to the real CONNECTED/FAILED outcome the
      // moment the response arrives.
      let stepIndex = 0;
      setState({ kind: 'submitting', step: AUTOMATION_STEPS[0] });
      stepIntervalRef.current = setInterval(() => {
        stepIndex = Math.min(stepIndex + 1, AUTOMATION_STEPS.length - 1);
        setState({ kind: 'submitting', step: AUTOMATION_STEPS[stepIndex]! });
      }, AUTOMATION_STEP_INTERVAL_MS);

      try {
        const res = await fetch('/api/backend/whatsapp/connection/embedded-signup/hosted-complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        });
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        if (!res.ok) {
          throw new Error(json?.message ?? 'Meta did not accept this connection.');
        }
        clearTimers();
        logSignup('info', 'Hosted Embedded Signup completed successfully.', { wabaId: data.wabaId });
        // submittedRef stays true through the brief "Connected" display so a
        // late-arriving FB.login callback (no authResponse) can't be
        // misread as a cancel and stomp this success state early — settle()
        // (below, after CONNECTED_DISPLAY_MS) resets it.
        setState({ kind: 'connected' });
        router.refresh();
        connectedTimeoutRef.current = setTimeout(() => settle({ kind: 'idle' }), CONNECTED_DISPLAY_MS);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Connection failed.';
        logSignup('warn', 'Hosted Embedded Signup completion request failed.', { wabaId: data.wabaId, message });
        settle({ kind: 'error', message });
      }
    },
    [settle, clearTimers, router],
  );

  /**
   * FB.login's own callback — fires once, whenever the SDK's popup closes,
   * whether that's because the user completed the flow or dismissed it. A
   * present `authResponse.code` just means Facebook Login succeeded; it is
   * captured for the eventual submit() and does *not* by itself mean
   * Embedded Signup finished (the WA_EMBEDDED_SIGNUP FINISH postMessage,
   * carrying the WABA id, is what actually triggers submission). An absent
   * authResponse means the popup closed without completing login at all —
   * treated as a cancel, unless a FINISH postMessage already submitted.
   */
  const handleFbLoginResponse = React.useCallback(
    (response: FacebookLoginResponse) => {
      if (response?.authResponse?.code) {
        codeRef.current = response.authResponse.code;
        logSignup('info', 'FB.login reported a successful authorization.');
        return;
      }
      if (submittedRef.current) return;
      logSignup('info', 'FB.login reported no authorization — treating as a cancel.');
      settle({ kind: 'idle' });
    },
    [settle],
  );

  React.useEffect(() => {
    function handleMessage(event: MessageEvent) {
      if (!isAllowedMetaOrigin(event.origin)) return;

      let parsed: EmbeddedSignupMessage;
      try {
        parsed = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
      } catch {
        // Meta's own docs note this channel can also carry plain, non-JSON
        // strings unrelated to Embedded Signup — never a crash, never a
        // silent black hole either: logged so a real integration problem is
        // visible without needing to reproduce it live.
        logSignup('warn', 'Received a non-JSON postMessage from an allowed Meta origin — ignoring.', {
          origin: event.origin,
        });
        return;
      }

      const signal = interpretEmbeddedSignupMessage(parsed);
      switch (signal.kind) {
        case 'finish':
          logSignup('info', 'Embedded Signup FINISH received.', {
            wabaId: signal.wabaId,
            hasPhoneNumberId: Boolean(signal.phoneNumberId),
            hasBusinessId: Boolean(signal.businessId),
            hasCode: Boolean(signal.code ?? codeRef.current),
          });
          void submit({
            wabaId: signal.wabaId,
            phoneNumberId: signal.phoneNumberId,
            businessId: signal.businessId,
            code: signal.code ?? codeRef.current,
          });
          break;
        case 'cancel':
          logSignup('info', 'Embedded Signup CANCEL received.');
          settle({ kind: 'idle' });
          break;
        case 'error':
          logSignup('warn', 'Embedded Signup ERROR reported by Meta.', { message: signal.message });
          settle({ kind: 'error', message: signal.message ?? 'Meta reported an error during setup. Please try again.' });
          break;
        case 'ignore':
        default:
          break;
      }
    }

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [submit, settle]);

  // Preload the SDK as soon as the card mounts, so FB.login can be invoked
  // synchronously from the click handler later — loading it lazily inside
  // handleConnect risks the browser's popup blocker no longer treating the
  // FB.login call as part of the original user gesture once the load
  // promise resolves.
  React.useEffect(() => {
    if (!appId || !configId) return;
    loadFacebookSdk(appId, graphApiVersion).catch((error) => {
      logSignup('warn', 'Failed to preload the Facebook SDK.', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    // appId/configId/graphApiVersion come from build-time env vars and
    // never actually change across a page's lifetime, but are listed here
    // so this effect only re-runs if they somehow did.
  }, [appId, configId, graphApiVersion]);

  // Clears any pending timers if the component unmounts mid-flow.
  React.useEffect(() => clearTimers, [clearTimers]);

  async function handleConnect() {
    if (!appId || !configId) return;

    submittedRef.current = false;
    codeRef.current = undefined;
    clearTimers();
    setState({ kind: 'opening' });

    try {
      await loadFacebookSdk(appId, graphApiVersion);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to load Meta's SDK.";
      logSignup('warn', 'Facebook SDK failed to load.', { message });
      setState({ kind: 'error', message });
      return;
    }

    if (!window.FB) {
      setState({ kind: 'error', message: "Meta's SDK did not initialize correctly. Please try again." });
      return;
    }

    logSignup('info', 'Launching FB.login for Embedded Signup.');
    setState({ kind: 'waiting' });
    window.FB.login(handleFbLoginResponse, {
      config_id: configId,
      response_type: 'code',
      override_default_response_type: true,
      extras: { sessionInfoVersion: '3' },
    });

    // The only things that end the 'waiting' state from here are the
    // WA_EMBEDDED_SIGNUP FINISH/CANCEL/ERROR postMessage (handleMessage
    // above), FB.login's own callback reporting no authorization
    // (handleFbLoginResponse), the user clicking "Cancel connection"
    // (handleCancel), or this safety timeout.
    timeoutRef.current = setTimeout(() => {
      if (!submittedRef.current) {
        logSignup('warn', 'Timed out waiting for Meta to report completion.');
        settle({ kind: 'error', message: 'Setup timed out waiting for Meta. Please try again.' });
      }
    }, POPUP_SAFETY_TIMEOUT_MS);
  }

  function handleCancel() {
    logSignup('info', 'User cancelled the connection attempt.');
    settle({ kind: 'idle' });
  }

  // A connection already existing takes priority over every other state
  // this card can be in — including an unconfigured browser build. Whether
  // this *browser build* can currently initiate a brand-new Embedded
  // Signup has no bearing on whether the workspace already has a working
  // connection; showing "not configured" here would incorrectly read as
  // "nothing is connected." Existing management controls (reconnect,
  // check, manual credentials) live in the Advanced Manual Setup section
  // below, unchanged.
  if (connection) {
    return (
      <Card className="border-primary/30">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            WhatsApp Connected
            <Badge variant={connectionStatusBadgeVariant(connection.status)}>
              {connection.status.replace(/_/g, ' ')}
            </Badge>
          </CardTitle>
          <CardDescription>
            {connection.displayPhoneNumber
              ? `Connected number: ${connection.displayPhoneNumber}`
              : 'This workspace already has a WhatsApp connection configured.'}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const unavailableMessage = !availability.available
    ? availability.message
    : !clientConfigured
      ? 'Meta Embedded Signup is not configured for this browser build. Set NEXT_PUBLIC_META_APP_ID and ' +
        'NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID and rebuild.'
      : undefined;

  if (unavailableMessage) {
    return (
      <Card className="border-primary/30">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Connect with Meta
            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-primary">
              Recommended
            </span>
          </CardTitle>
          <CardDescription>
            The guided setup — sign in with Facebook, pick your WhatsApp Business Account, and we
            handle the rest.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button type="button" disabled title={unavailableMessage}>
            Connect with Meta
          </Button>
          <p className="text-sm text-muted-foreground">{unavailableMessage}</p>
        </CardContent>
      </Card>
    );
  }

  const busy =
    state.kind === 'opening' ||
    state.kind === 'waiting' ||
    state.kind === 'submitting' ||
    state.kind === 'connected';
  const label =
    state.kind === 'submitting'
      ? AUTOMATION_STEP_LABELS[state.step]
      : state.kind === 'connected'
        ? 'Connected ✓'
        : state.kind === 'waiting'
          ? 'Waiting for Meta…'
          : state.kind === 'opening'
            ? 'Opening…'
            : state.kind === 'error'
              ? 'Retry'
              : 'Connect with Meta';

  return (
    <Card className="border-primary/30">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Connect with Meta
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-primary">
            Recommended
          </span>
        </CardTitle>
        <CardDescription>
          Sign in with Facebook, pick your WhatsApp Business Account, and we handle the rest —
          registration, webhook setup, and verification all happen automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {state.kind === 'error' ? <Alert>{state.message}</Alert> : null}
        <Button type="button" onClick={handleConnect} disabled={busy}>
          {label}
        </Button>
        {state.kind === 'waiting' ? (
          <>
            <p className="text-xs text-muted-foreground">
              Complete the setup in the popup window. If you don&apos;t see it, check for a blocked
              popup notification in your browser&apos;s address bar.
            </p>
            <Button type="button" variant="outline" onClick={handleCancel}>
              Cancel connection
            </Button>
          </>
        ) : null}
        {state.kind === 'submitting' ? (
          <p className="text-xs text-muted-foreground">
            Finishing setup automatically — no PIN, access token, or webhook token needed from you.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
