'use client';

import * as React from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Alert, Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from '@cloudvision/ui';
import type { CampaignSettingsSummary, GroupSummary, WhatsAppConnectionSummary } from '@cloudvision/shared';

export interface CampaignSettingsClientProps {
  initial: CampaignSettingsSummary;
  groups: GroupSummary[];
  connection: WhatsAppConnectionSummary | null;
}

async function callApi<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/backend${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

export function CampaignSettingsClient({ initial, groups, connection }: CampaignSettingsClientProps) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);

  const [defaultConnectionId, setDefaultConnectionId] = React.useState(initial.defaultConnectionId ?? '');
  const [defaultTestPhoneNumber, setDefaultTestPhoneNumber] = React.useState(initial.defaultTestPhoneNumber ?? '');
  const [defaultWhatsappSendRatePerMinute, setDefaultWhatsappSendRatePerMinute] = React.useState(
    String(initial.defaultWhatsappSendRatePerMinute),
  );
  const [retryFailedMessages, setRetryFailedMessages] = React.useState(initial.retryFailedMessages);
  const [maxRetryAttempts, setMaxRetryAttempts] = React.useState(String(initial.maxRetryAttempts));

  const [maxRecipientsPerCampaign, setMaxRecipientsPerCampaign] = React.useState(
    initial.maxRecipientsPerCampaign !== null ? String(initial.maxRecipientsPerCampaign) : '',
  );
  const [dailySendLimit, setDailySendLimit] = React.useState(
    initial.dailySendLimit !== null ? String(initial.dailySendLimit) : '',
  );
  const [monthlySendLimit, setMonthlySendLimit] = React.useState(
    initial.monthlySendLimit !== null ? String(initial.monthlySendLimit) : '',
  );

  const [defaultGroupId, setDefaultGroupId] = React.useState(initial.defaultGroupId ?? '');
  const [defaultScheduleTimezone, setDefaultScheduleTimezone] = React.useState(initial.defaultScheduleTimezone);
  const [defaultCampaignNamingFormat, setDefaultCampaignNamingFormat] = React.useState(
    initial.defaultCampaignNamingFormat ?? '',
  );

  async function handleSave() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await callApi('/campaigns/settings', 'PATCH', {
        defaultConnectionId: defaultConnectionId || null,
        defaultTestPhoneNumber: defaultTestPhoneNumber || null,
        defaultWhatsappSendRatePerMinute: Number(defaultWhatsappSendRatePerMinute),
        retryFailedMessages,
        maxRetryAttempts: Number(maxRetryAttempts),
        maxRecipientsPerCampaign: maxRecipientsPerCampaign ? Number(maxRecipientsPerCampaign) : null,
        dailySendLimit: dailySendLimit ? Number(dailySendLimit) : null,
        monthlySendLimit: monthlySendLimit ? Number(monthlySendLimit) : null,
        defaultGroupId: defaultGroupId || null,
        defaultScheduleTimezone,
        defaultCampaignNamingFormat: defaultCampaignNamingFormat || null,
      });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save campaign settings.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-foreground">Campaign Settings</h2>
        <p className="text-sm text-muted-foreground">Defaults and limits applied across every campaign in this workspace.</p>
      </div>

      {error ? <Alert>{error}</Alert> : null}
      {saved ? (
        <p className="flex items-center gap-1.5 text-sm text-emerald-500">
          <CheckCircle2 className="h-4 w-4" /> Settings saved.
        </p>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>WhatsApp Settings</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="cs-connection">Default WhatsApp connection</Label>
            <select
              id="cs-connection"
              className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
              value={defaultConnectionId}
              onChange={(e) => setDefaultConnectionId(e.target.value)}
            >
              <option value="">None</option>
              {connection ? (
                <option value={connection.id}>
                  {connection.displayPhoneNumber ?? connection.id} — {connection.status}
                </option>
              ) : null}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cs-test-number">Default test number</Label>
            <Input id="cs-test-number" autoComplete="off" placeholder="+15551234567" value={defaultTestPhoneNumber} onChange={(e) => setDefaultTestPhoneNumber(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cs-retry-attempts">Max retry attempts</Label>
            <Input id="cs-retry-attempts" type="number" min={0} value={maxRetryAttempts} onChange={(e) => setMaxRetryAttempts(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input type="checkbox" checked={retryFailedMessages} onChange={(e) => setRetryFailedMessages(e.target.checked)} />
            Retry failed messages
          </label>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Sending Limits</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="cs-max-recipients">Maximum recipients per campaign</Label>
            <Input id="cs-max-recipients" type="number" min={1} placeholder="Plan default" value={maxRecipientsPerCampaign} onChange={(e) => setMaxRecipientsPerCampaign(e.target.value)} />
          </div>
          <div />
          <div className="space-y-1.5">
            <Label htmlFor="cs-wa-rate">WhatsApp rate per minute</Label>
            <Input id="cs-wa-rate" type="number" min={1} value={defaultWhatsappSendRatePerMinute} onChange={(e) => setDefaultWhatsappSendRatePerMinute(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cs-daily-limit">Daily limit</Label>
            <Input id="cs-daily-limit" type="number" min={1} placeholder="No limit" value={dailySendLimit} onChange={(e) => setDailySendLimit(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cs-monthly-limit">Monthly limit</Label>
            <Input id="cs-monthly-limit" type="number" min={1} placeholder="No limit" value={monthlySendLimit} onChange={(e) => setMonthlySendLimit(e.target.value)} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Defaults</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="cs-default-group">Default group</Label>
            <select
              id="cs-default-group"
              className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
              value={defaultGroupId}
              onChange={(e) => setDefaultGroupId(e.target.value)}
            >
              <option value="">None</option>
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cs-timezone">Default schedule timezone</Label>
            <Input id="cs-timezone" autoComplete="off" value={defaultScheduleTimezone} onChange={(e) => setDefaultScheduleTimezone(e.target.value)} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="cs-naming-format">Default campaign naming format</Label>
            <Input
              id="cs-naming-format"
              autoComplete="off"
              placeholder="{channel} Campaign - {date}"
              value={defaultCampaignNamingFormat}
              onChange={(e) => setDefaultCampaignNamingFormat(e.target.value)}
            />
          </div>
        </CardContent>
      </Card>

      <Button type="button" onClick={handleSave} disabled={busy}>
        {busy ? 'Saving…' : 'Save settings'}
      </Button>
    </div>
  );
}
