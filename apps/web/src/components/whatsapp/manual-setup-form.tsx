'use client';

import * as React from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@cloudvision/ui';
import type { WhatsAppConnectionSummary } from '@cloudvision/shared';

export interface ManualSetupFormProps {
  initialConnection: WhatsAppConnectionSummary | null;
}

type ActionState = { kind: 'idle' } | { kind: 'success'; message: string } | { kind: 'error'; message: string };

interface VerifyResult {
  verified: boolean;
  details?: { displayPhoneNumber?: string };
  error?: string;
}

function statusBadgeVariant(status: string): 'success' | 'danger' | 'warning' {
  if (status === 'CONNECTED') return 'success';
  if (status === 'ERROR' || status === 'SUBSCRIPTION_FAILED' || status === 'TOKEN_EXPIRED')
    return 'danger';
  return 'warning';
}

export function ManualSetupForm({ initialConnection }: ManualSetupFormProps) {
  const [connection, setConnection] = React.useState(initialConnection);
  const [phoneNumberId, setPhoneNumberId] = React.useState(initialConnection?.phoneNumberId ?? '');
  const [wabaId, setWabaId] = React.useState(initialConnection?.wabaId ?? '');
  // Secrets live only in this component's local state — never written to
  // localStorage/sessionStorage, and cleared immediately after a
  // successful save.
  const [accessToken, setAccessToken] = React.useState('');
  const [webhookVerifyToken, setWebhookVerifyToken] = React.useState('');
  const [pin, setPin] = React.useState('');
  const [busy, setBusy] = React.useState<'verify' | 'save' | 'check' | 'reconnect' | null>(null);
  const [state, setState] = React.useState<ActionState>({ kind: 'idle' });

  // A plain `useState(initialConnection?...)` only seeds the initial value —
  // it goes stale if this component stays mounted across a server refresh
  // that returns a different `initialConnection` (e.g. after switching
  // workspace without a full page reload). Resync explicitly so a revisit
  // or refresh always reflects what is actually saved server-side.
  React.useEffect(() => {
    setConnection(initialConnection);
    setPhoneNumberId(initialConnection?.phoneNumberId ?? '');
    setWabaId(initialConnection?.wabaId ?? '');
  }, [initialConnection]);

  const canSave = Boolean(phoneNumberId && wabaId && accessToken && webhookVerifyToken);
  const canVerify = Boolean(phoneNumberId && accessToken);

  function buildPayload() {
    return {
      phoneNumberId,
      wabaId,
      accessToken,
      webhookVerifyToken,
      ...(pin ? { twoStepVerificationPin: pin } : {}),
    };
  }

  async function callApi<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`/api/backend${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
    if (!res.ok) {
      throw new Error(json?.message ?? 'Request failed.');
    }
    return json as T;
  }

  async function handleVerify() {
    setBusy('verify');
    setState({ kind: 'idle' });
    try {
      const result = await callApi<VerifyResult>(
        '/whatsapp/connection/manual/verify',
        buildPayload(),
      );
      if (result.verified) {
        setState({
          kind: 'success',
          message: `Verified — ${result.details?.displayPhoneNumber ?? 'phone number'} reachable on Meta.`,
        });
      } else {
        setState({ kind: 'error', message: result.error ?? 'Meta rejected these credentials.' });
      }
    } catch (error) {
      setState({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Verification failed.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    setBusy('save');
    setState({ kind: 'idle' });
    try {
      const result = await callApi<{ connection: WhatsAppConnectionSummary }>(
        '/whatsapp/connection/manual',
        buildPayload(),
      );
      setConnection(result.connection);
      setAccessToken('');
      setWebhookVerifyToken('');
      setPin('');
      setState({ kind: 'success', message: 'Connection saved. Tokens are encrypted at rest.' });
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : 'Save failed.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleCheck() {
    setBusy('check');
    setState({ kind: 'idle' });
    try {
      const result = await callApi<{ connection: WhatsAppConnectionSummary }>(
        '/whatsapp/connection/check',
      );
      setConnection(result.connection);
      setState({
        kind: 'success',
        message: `Status: ${result.connection.status.replace(/_/g, ' ')}`,
      });
    } catch (error) {
      setState({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Check failed.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleReconnect() {
    setBusy('reconnect');
    setState({ kind: 'idle' });
    try {
      const result = await callApi<{ connection: WhatsAppConnectionSummary }>(
        '/whatsapp/connection/reconnect',
      );
      setConnection(result.connection);
      setState({ kind: 'success', message: 'Ready — re-enter credentials below and save again.' });
    } catch (error) {
      setState({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Reconnect failed.',
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Advanced manual setup</CardTitle>
        <CardDescription>
          For teams that already have WhatsApp Cloud API credentials. Tokens are encrypted before
          storage and are never sent back to the browser — re-enter both tokens each time you save.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {connection ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm">
            <Badge variant={statusBadgeVariant(connection.status)}>
              {connection.status.replace(/_/g, ' ')}
            </Badge>
            {connection.maskedAccessTokenHint ? (
              <span className="text-muted-foreground">
                Token: <span className="font-mono">{connection.maskedAccessTokenHint}</span>
              </span>
            ) : null}
            {connection.displayPhoneNumber ? (
              <span className="text-muted-foreground">
                Number: <span className="text-foreground">{connection.displayPhoneNumber}</span>
              </span>
            ) : null}
            {connection.phoneNumberId ? (
              <span className="text-muted-foreground">
                Phone Number ID: <span className="font-mono text-foreground">{connection.phoneNumberId}</span>
              </span>
            ) : null}
            {connection.wabaId ? (
              <span className="text-muted-foreground">
                WABA ID: <span className="font-mono text-foreground">{connection.wabaId}</span>
              </span>
            ) : null}
          </div>
        ) : null}

        {state.kind === 'error' ? <Alert>{state.message}</Alert> : null}
        {state.kind === 'success' ? (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-400">
            {state.message}
          </div>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="wa-phone-number-id-field">Phone Number ID</Label>
            <Input
              id="wa-phone-number-id-field"
              name="wa-phone-number-id-field"
              value={phoneNumberId}
              onChange={(event) => setPhoneNumberId(event.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              data-form-type="other"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wa-waba-id-field">WhatsApp Business Account ID</Label>
            <Input
              id="wa-waba-id-field"
              name="wa-waba-id-field"
              value={wabaId}
              onChange={(event) => setWabaId(event.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              data-form-type="other"
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="wa-access-token-field">Permanent Access Token</Label>
            <Input
              id="wa-access-token-field"
              name="wa-access-token-field"
              type="password"
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              data-form-type="other"
              value={accessToken}
              onChange={(event) => setAccessToken(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wa-webhook-verify-token-field">Webhook Verify Token</Label>
            <Input
              id="wa-webhook-verify-token-field"
              name="wa-webhook-verify-token-field"
              type="password"
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              data-form-type="other"
              value={webhookVerifyToken}
              onChange={(event) => setWebhookVerifyToken(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wa-two-step-pin-field">Two-step verification PIN (optional)</Label>
            <Input
              id="wa-two-step-pin-field"
              name="wa-two-step-pin-field"
              inputMode="numeric"
              maxLength={6}
              autoComplete="off"
              data-1p-ignore
              data-lpignore="true"
              data-form-type="other"
              value={pin}
              onChange={(event) => setPin(event.target.value.replace(/\D/g, ''))}
            />
          </div>
        </div>
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={handleVerify}
          disabled={busy !== null || !canVerify}
        >
          {busy === 'verify' ? 'Verifying…' : 'Verify credentials'}
        </Button>
        <Button type="button" onClick={handleSave} disabled={busy !== null || !canSave}>
          {busy === 'save' ? 'Saving…' : 'Save connection'}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={handleCheck}
          disabled={busy !== null || !connection}
        >
          {busy === 'check' ? 'Checking…' : 'Check connection'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={handleReconnect}
          disabled={busy !== null || !connection}
        >
          {busy === 'reconnect' ? 'Preparing…' : 'Reconnect'}
        </Button>
      </CardFooter>
    </Card>
  );
}
