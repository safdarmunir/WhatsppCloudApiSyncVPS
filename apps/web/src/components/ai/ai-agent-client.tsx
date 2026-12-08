'use client';

import * as React from 'react';
import Link from 'next/link';
import { Bot, BookOpen, History, Pause, Play } from 'lucide-react';
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Label, Spinner, Textarea } from '@cloudvision/ui';
import {
  AI_PROVIDER_LABELS,
  AI_TONES,
  type AiAgentOverview,
  type AiProviderName,
  type AiTone,
} from '@cloudvision/shared/ai-agent';
import { AiProviderCard } from './ai-provider-card';

const TONE_LABELS: Record<AiTone, string> = {
  PROFESSIONAL: 'Professional',
  FRIENDLY: 'Friendly',
  CONCISE: 'Concise',
  CUSTOM: 'Custom',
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

export interface AiAgentClientProps {
  initial: AiAgentOverview;
  canManage: boolean;
}

/**
 * The AI Agent's home: who the agent is, which provider answers for it, and
 * whether it is live.
 *
 * The provider's API key only ever travels one way. What comes back is the
 * masked hint the API computed at write time, so nothing here can reveal a
 * stored key — not through the DOM, not through a re-render, not through the
 * network tab.
 */
export function AiAgentClient({ initial, canManage }: AiAgentClientProps) {
  const [overview, setOverview] = React.useState(initial);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const agent = overview.agent;
  const [form, setForm] = React.useState({
    name: agent?.name ?? 'CloudVision Assistant',
    systemInstructions: agent?.systemInstructions ?? '',
    tone: (agent?.tone ?? 'PROFESSIONAL') as AiTone,
    fallbackMessage: agent?.fallbackMessage ?? '',
    autoReplyEnabled: agent?.autoReplyEnabled ?? true,
    handoverEnabled: agent?.handoverEnabled ?? true,
  });

  const reload = React.useCallback(async () => {
    setOverview(await call<AiAgentOverview>('/ai-agent'));
  }, []);

  if (!overview.entitled) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>AI Agent</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            The AI Agent is not part of your current plan. Upgrade to let an assistant answer WhatsApp messages from your own
            knowledge base.
          </p>
          <Link href="/subscription">
            <Button type="button">See plans</Button>
          </Link>
        </CardContent>
      </Card>
    );
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      await call('/ai-agent', { method: 'PUT', body: JSON.stringify(form) });
      await reload();
      setNotice('Agent saved.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The agent could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  async function toggleStatus() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await call(agent?.status === 'ACTIVE' ? '/ai-agent/pause' : '/ai-agent/activate', { method: 'POST' });
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That could not be done.');
    } finally {
      setBusy(false);
    }
  }

  const isActive = agent?.status === 'ACTIVE';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-semibold text-foreground">
            <Bot className="h-5 w-5" aria-hidden />
            AI Agent
          </h2>
          <p className="text-sm text-muted-foreground">
            Answers incoming WhatsApp messages from your knowledge base, and hands over to your team when it should not answer.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={isActive ? 'success' : agent ? 'warning' : 'neutral'} data-testid="agent-status">
            {isActive ? 'Active' : agent ? (agent.status === 'PAUSED' ? 'Paused' : 'Draft') : 'Not set up'}
          </Badge>
          {canManage && agent ? (
            <Button type="button" variant="outline" onClick={toggleStatus} disabled={busy}>
              {isActive ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              {isActive ? 'Pause agent' : 'Activate agent'}
            </Button>
          ) : null}
        </div>
      </div>

      {error ? <Alert>{error}</Alert> : null}
      {notice ? <p className="text-sm text-emerald-400">{notice}</p> : null}
      {agent && !overview.providerConfigured ? (
        <Alert>Connect an AI provider below before activating the agent.</Alert>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Link href="/ai-agent/knowledge">
          <Button type="button" variant="outline">
            <BookOpen className="h-4 w-4" />
            Knowledge base{agent ? ` (${agent.knowledgeSources})` : ''}
          </Button>
        </Link>
        <Link href="/ai-agent/history">
          <Button type="button" variant="outline">
            <History className="h-4 w-4" />
            AI history
          </Button>
        </Link>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Agent</CardTitle>
          </CardHeader>
          <CardContent>
            <form className="space-y-4" onSubmit={save}>
              <div className="space-y-1.5">
                <Label htmlFor="ai-name">Name</Label>
                <Input
                  id="ai-name"
                  value={form.name}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  disabled={!canManage}
                  maxLength={80}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="ai-instructions">What it should know about your business</Label>
                <Textarea
                  id="ai-instructions"
                  rows={4}
                  value={form.systemInstructions}
                  onChange={(event) => setForm({ ...form, systemInstructions: event.target.value })}
                  disabled={!canManage}
                  placeholder="We sell laptops and accessories. Always confirm stock before promising delivery."
                />
                <p className="text-xs text-muted-foreground">
                  Facts belong in the knowledge base — this is for how the agent should behave.
                </p>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="ai-tone">Tone</Label>
                  <select
                    id="ai-tone"
                    className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={form.tone}
                    onChange={(event) => setForm({ ...form, tone: event.target.value as AiTone })}
                    disabled={!canManage}
                  >
                    {AI_TONES.map((tone) => (
                      <option key={tone} value={tone}>
                        {TONE_LABELS[tone]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ai-fallback">Message sent when it hands over</Label>
                  <Input
                    id="ai-fallback"
                    value={form.fallbackMessage}
                    onChange={(event) => setForm({ ...form, fallbackMessage: event.target.value })}
                    disabled={!canManage}
                    maxLength={300}
                    placeholder="Let me get a colleague to help with that."
                  />
                </div>
              </div>

              <div className="space-y-2">
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={form.autoReplyEnabled}
                    onChange={(event) => setForm({ ...form, autoReplyEnabled: event.target.checked })}
                    disabled={!canManage}
                  />
                  <span>
                    Reply automatically to incoming messages
                    <span className="block text-xs text-muted-foreground">
                      Turn this off to keep the agent for Automation flows only.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={form.handoverEnabled}
                    onChange={(event) => setForm({ ...form, handoverEnabled: event.target.checked })}
                    disabled={!canManage}
                  />
                  <span>
                    Hand over to a human when unsure
                    <span className="block text-xs text-muted-foreground">
                      Always on for an explicit request for a person.
                    </span>
                  </span>
                </label>
              </div>

              {canManage ? (
                <Button type="submit" disabled={saving}>
                  {saving ? <Spinner className="h-4 w-4" /> : null}
                  Save agent
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">You do not have permission to change the AI Agent.</p>
              )}
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Usage</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <UsageRow label="Answers today" value={overview.usage.today.requests} />
            <UsageRow label="Tokens today" value={overview.usage.today.totalTokens} />
            <UsageRow label="Answers this month" value={overview.usage.month.requests} />
            <UsageRow label="Tokens this month" value={overview.usage.month.totalTokens} />
            <p className="text-xs text-muted-foreground">
              Every AI reply also uses one of your monthly outbound messages.
            </p>
          </CardContent>
        </Card>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-foreground">AI provider</h3>
        <p className="mb-3 text-sm text-muted-foreground">
          Connect one provider. Your key is encrypted before it is stored and is never shown again.
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          {(Object.keys(AI_PROVIDER_LABELS) as AiProviderName[]).map((provider) => (
            <AiProviderCard
              key={provider}
              provider={provider}
              settings={overview.provider}
              canManage={canManage}
              onChanged={reload}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function UsageRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium text-foreground">{value.toLocaleString()}</span>
    </div>
  );
}
