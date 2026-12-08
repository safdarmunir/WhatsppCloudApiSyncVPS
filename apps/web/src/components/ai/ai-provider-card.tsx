'use client';

import * as React from 'react';
import { CheckCircle2, KeyRound, PlugZap, XCircle } from 'lucide-react';
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Label, Spinner } from '@cloudvision/ui';
import {
  AI_PROVIDER_DEFAULT_MODEL,
  AI_PROVIDER_LABELS,
  AI_PROVIDER_MODEL_LABELS,
  AI_PROVIDER_MODELS,
  type AiProviderName,
  type AiProviderSettingsView,
} from '@cloudvision/shared/ai-agent';

const KEY_PLACEHOLDERS: Record<AiProviderName, string> = {
  OPENAI: 'sk-…',
  ANTHROPIC: 'sk-ant-…',
  GEMINI: 'AIza…',
  OLLAMA: 'Ollama API key',
};

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/backend${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

export interface AiProviderCardProps {
  provider: AiProviderName;
  settings: AiProviderSettingsView;
  canManage: boolean;
  onChanged: () => Promise<void> | void;
}

/**
 * One provider's connection card.
 *
 * The key field is write-only by construction: it starts empty, is cleared
 * the moment a save succeeds, and the card renders the API's masked hint
 * instead. There is no code path here that could display a stored key,
 * because the browser is never sent one.
 */
export function AiProviderCard({ provider, settings, canManage, onChanged }: AiProviderCardProps) {
  const connected = settings.configured && settings.provider === provider;
  const [apiKey, setApiKey] = React.useState('');
  const [model, setModel] = React.useState(connected ? (settings.model ?? '') : AI_PROVIDER_DEFAULT_MODEL[provider]);
  const [replacing, setReplacing] = React.useState(false);
  const [busy, setBusy] = React.useState<'save' | 'test' | 'disconnect' | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const otherConnected = settings.configured && settings.provider !== provider;
  // Providers with friendly model names get a fixed dropdown. A stored model
  // outside the list is still offered, so the dropdown never misreports it.
  const modelLabels = AI_PROVIDER_MODEL_LABELS[provider];
  const modelOptions =
    model && !AI_PROVIDER_MODELS[provider].includes(model) ? [model, ...AI_PROVIDER_MODELS[provider]] : AI_PROVIDER_MODELS[provider];
  const showKeyField = canManage && (!connected || replacing);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setBusy('save');
    try {
      await call('/ai-agent/provider', {
        method: 'PUT',
        body: JSON.stringify({
          provider,
          ...(apiKey ? { apiKey } : {}),
          model: model.trim() || AI_PROVIDER_DEFAULT_MODEL[provider],
        }),
      });
      // The key leaves the form the instant it is stored; from here on the
      // card only ever shows the masked hint.
      setApiKey('');
      setReplacing(false);
      setNotice('Connected.');
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That provider could not be connected.');
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    setError(null);
    setNotice(null);
    setBusy('test');
    try {
      await call('/ai-agent/provider/test', { method: 'POST' });
      setNotice('Connection is working.');
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The connection test failed.');
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    setError(null);
    setNotice(null);
    setBusy('disconnect');
    try {
      await call('/ai-agent/provider', { method: 'DELETE' });
      setApiKey('');
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The provider could not be disconnected.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card data-testid={`provider-card-${provider}`} className={connected ? 'border-primary/50' : undefined}>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="text-base">{AI_PROVIDER_LABELS[provider]}</CardTitle>
        {connected ? (
          <Badge variant={settings.status === 'CONNECTED' ? 'success' : settings.status === 'ERROR' ? 'danger' : 'neutral'}>
            {settings.status === 'CONNECTED' ? 'Connected' : settings.status === 'ERROR' ? 'Needs attention' : 'Not verified'}
          </Badge>
        ) : (
          <Badge variant="neutral">Not connected</Badge>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? <Alert>{error}</Alert> : null}
        {notice ? (
          <p className="flex items-center gap-1.5 text-xs text-emerald-400">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
            {notice}
          </p>
        ) : null}

        {connected ? (
          <dl className="space-y-1 text-xs text-muted-foreground">
            <div className="flex justify-between gap-2">
              <dt>API key</dt>
              <dd data-testid={`provider-key-hint-${provider}`} className="font-mono text-foreground">
                {settings.apiKeyMaskedHint ?? '••••••••'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt>Model</dt>
              <dd className="text-foreground">{settings.model ?? '—'}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt>Last verified</dt>
              <dd className="text-foreground">
                {settings.lastVerifiedAt ? new Date(settings.lastVerifiedAt).toLocaleString() : 'Never'}
              </dd>
            </div>
          </dl>
        ) : otherConnected ? (
          <p className="text-xs text-muted-foreground">
            Connecting {AI_PROVIDER_LABELS[provider]} replaces {AI_PROVIDER_LABELS[settings.provider!]}. The old key is deleted,
            not kept.
          </p>
        ) : null}

        <form className="space-y-3" onSubmit={save}>
          {showKeyField ? (
            <div className="space-y-1.5">
              <Label htmlFor={`key-${provider}`}>API key</Label>
              <Input
                id={`key-${provider}`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={KEY_PLACEHOLDERS[provider]}
              />
              <p className="text-xs text-muted-foreground">Encrypted before storage. It is never shown again.</p>
            </div>
          ) : null}

          {canManage && modelLabels ? (
            <div className="space-y-1.5">
              <Label htmlFor={`model-${provider}`}>Model</Label>
              <select
                id={`model-${provider}`}
                className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              >
                {modelOptions.map((option) => (
                  <option key={option} value={option}>
                    {modelLabels[option] ?? option}
                  </option>
                ))}
              </select>
            </div>
          ) : canManage ? (
            <div className="space-y-1.5">
              <Label htmlFor={`model-${provider}`}>Model</Label>
              <Input
                id={`model-${provider}`}
                list={`models-${provider}`}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder={AI_PROVIDER_DEFAULT_MODEL[provider]}
              />
              <datalist id={`models-${provider}`}>
                {AI_PROVIDER_MODELS[provider].map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
            </div>
          ) : null}


          {canManage ? (
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={busy !== null || (!connected && !apiKey)}>
                {busy === 'save' ? <Spinner className="h-3.5 w-3.5" /> : <PlugZap className="h-3.5 w-3.5" />}
                {connected ? 'Save' : 'Connect'}
              </Button>
              {connected ? (
                <>
                  <Button type="button" size="sm" variant="outline" onClick={test} disabled={busy !== null}>
                    {busy === 'test' ? <Spinner className="h-3.5 w-3.5" /> : null}
                    Test connection
                  </Button>
                  {replacing ? null : (
                    <Button type="button" size="sm" variant="outline" onClick={() => setReplacing(true)} disabled={busy !== null}>
                      <KeyRound className="h-3.5 w-3.5" />
                      Replace key
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" onClick={disconnect} disabled={busy !== null}>
                    <XCircle className="h-3.5 w-3.5" />
                    Disconnect
                  </Button>
                </>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">You do not have permission to change this.</p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
