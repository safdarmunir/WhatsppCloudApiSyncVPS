'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { ArrowLeft, CheckCircle2, Clock, Gauge, Send, Users } from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Textarea,
} from '@cloudvision/ui';
import type {
  CampaignAudiencePreview,
  CampaignDetail,
  CampaignSettingsSummary,
  ContactVariableField,
  GroupSummary,
  TemplateSummary,
  WhatsAppConnectionSummary,
  WhatsAppVariableMapping,
  WhatsAppVariableSource,
} from '@cloudvision/shared';
import { AudienceSampleLists } from './audience-sample-list';
import { TemplatePreview, resolveTemplatePreviewFromMapping } from '../templates/template-preview';
import {
  parseTemplateRequirements,
  type RawTemplateComponent,
  type TemplateRequirements,
} from '@/lib/template-requirements';
import { E164_REGEX, normalizeE164Input } from '@/lib/phone';
import { browserTimezone, listTimezones, utcIsoToZonedParts, zonedDateTimeToUtcIso } from '@/lib/timezone';

/**
 * Deliberately web-local (not imported as a runtime value from
 * @cloudvision/shared): a client component importing a runtime value —
 * not just a type — from that package pulls its whole barrel into the
 * browser bundle, including Node-only modules (session-token, password)
 * that break the webpack build. Must stay byte-for-byte identical to
 * CONTACT_VARIABLE_FIELDS in packages/shared/src/campaigns.ts.
 */
const CONTACT_VARIABLE_FIELDS: readonly ContactVariableField[] = ['name', 'waId', 'email', 'companyName', 'city'];

const FIELD_LABELS: Record<ContactVariableField, string> = {
  name: 'Contact name',
  waId: 'Phone number',
  email: 'Email',
  companyName: 'Company',
  city: 'City',
};

const FIELD_CHIP_LABELS: Record<ContactVariableField, string> = {
  name: 'Name',
  waId: 'Phone',
  email: 'Email',
  companyName: 'Company',
  city: 'City',
};

const DEFAULT_SETTINGS: CampaignSettingsSummary = {
  defaultConnectionId: null,
  defaultTestPhoneNumber: null,
  defaultWhatsappSendRatePerMinute: 60,
  retryFailedMessages: false,
  maxRetryAttempts: 3,
  maxRecipientsPerCampaign: null,
  dailySendLimit: null,
  monthlySendLimit: null,
  defaultGroupId: null,
  defaultScheduleTimezone: 'UTC',
  defaultCampaignNamingFormat: null,
  updatedAt: null,
};

export interface WhatsAppCampaignWizardProps {
  groups: GroupSummary[];
  templates: TemplateSummary[];
  connection: WhatsAppConnectionSummary | null;
  settings?: CampaignSettingsSummary;
  /** When present, reopens this existing DRAFT campaign for editing instead of creating a new one. */
  initialCampaign?: CampaignDetail;
}

const DEFAULT_CONTACT_FIELD_SOURCE: WhatsAppVariableSource = { type: 'contact_field', field: 'name' };

export const VARIABLE_MAPPING_INCOMPLETE_MESSAGE = 'Map all template variables before continuing.';

export function isSourceComplete(source: WhatsAppVariableSource | undefined | null): boolean {
  if (!source) return false;
  if (source.type === 'contact_field') return Boolean(source.field);
  if (source.type === 'static') return Boolean(source.value && source.value.trim().length > 0);
  return false;
}

/**
 * Fills in every required slot (header/body[0..bodyParamCount)/each button
 * param) that's still missing with the same default the UI shows, and drops
 * anything the current template no longer needs (e.g. a stale body entry
 * left over from a previously-selected template with more variables). The
 * returned mapping's `body` array always has exactly `bodyParamCount`
 * entries, in {{1}} → body[0], {{2}} → body[1], … order — never a shorter
 * array with holes.
 */
export function initializeVariableMapping(
  mapping: WhatsAppVariableMapping,
  requirements: TemplateRequirements,
): WhatsAppVariableMapping {
  const next: WhatsAppVariableMapping = { ...mapping };

  if (requirements.headerNeedsText && !next.header) {
    next.header = DEFAULT_CONTACT_FIELD_SOURCE;
  } else if (!requirements.headerNeedsText) {
    delete next.header;
  }

  if (requirements.bodyParamCount > 0) {
    next.body = Array.from(
      { length: requirements.bodyParamCount },
      (_, index) => mapping.body?.[index] ?? DEFAULT_CONTACT_FIELD_SOURCE,
    );
  } else {
    delete next.body;
  }

  if (requirements.buttonParams.length > 0) {
    next.buttons = requirements.buttonParams.map((button) => ({
      index: button.index,
      source: mapping.buttons?.find((b) => b.index === button.index)?.source ?? DEFAULT_CONTACT_FIELD_SOURCE,
    }));
  } else {
    delete next.buttons;
  }

  return next;
}

/** True only when every slot the template actually requires has a complete source — the gate for sending/scheduling. */
export function isVariableMappingComplete(
  mapping: WhatsAppVariableMapping,
  requirements: TemplateRequirements,
): boolean {
  if (requirements.headerNeedsText && !isSourceComplete(mapping.header)) return false;
  for (let index = 0; index < requirements.bodyParamCount; index += 1) {
    if (!isSourceComplete(mapping.body?.[index])) return false;
  }
  for (const button of requirements.buttonParams) {
    if (!isSourceComplete(mapping.buttons?.find((b) => b.index === button.index)?.source)) return false;
  }
  return true;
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

export function bodyText(components: unknown): string {
  const list = Array.isArray(components) ? (components as RawTemplateComponent[]) : [];
  return list.find((c) => c?.type?.toUpperCase() === 'BODY')?.text ?? '';
}

export function sourceLabel(source: WhatsAppVariableSource | undefined): string {
  if (!source) return 'Not set';
  if (source.type === 'static') return `"${source.value ?? ''}"`;
  return source.field ? FIELD_LABELS[source.field] : 'Not set';
}

/** One variable slot: a row of "insert field" chips plus a custom-text toggle — replaces the old dropdown-based editor with the requested chip UI. */
function VariableSlotEditor({
  label,
  value,
  onChange,
  error,
}: {
  label: string;
  value: WhatsAppVariableSource | undefined;
  onChange: (source: WhatsAppVariableSource) => void;
  error?: boolean;
}) {
  const isStatic = value?.type === 'static';
  return (
    <div className="space-y-1.5" data-variable-slot={label}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm font-medium text-foreground">{label}</span>
        {error ? <span className="text-xs text-destructive">Required</span> : null}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {CONTACT_VARIABLE_FIELDS.map((field) => {
          const active = value?.type === 'contact_field' && value.field === field;
          return (
            <button
              key={field}
              type="button"
              onClick={() => onChange({ type: 'contact_field', field })}
              className={
                'rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:bg-muted')
              }
            >
              {FIELD_CHIP_LABELS[field]}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => onChange({ type: 'static', value: isStatic ? (value?.value ?? '') : '' })}
          className={
            'rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
            (isStatic ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-muted')
          }
        >
          Custom text
        </button>
      </div>
      {isStatic ? (
        <Input
          autoComplete="off"
          placeholder="Enter fixed text for every recipient"
          value={value?.type === 'static' ? (value.value ?? '') : ''}
          onChange={(event) => onChange({ type: 'static', value: event.target.value })}
        />
      ) : null}
    </div>
  );
}

interface FieldErrors {
  name?: string;
  groupId?: string;
  templateId?: string;
  headerMediaUrl?: string;
  schedule?: string;
}

export function WhatsAppCampaignWizard({
  groups,
  templates,
  connection,
  settings = DEFAULT_SETTINGS,
  initialCampaign,
}: WhatsAppCampaignWizardProps) {
  const router = useRouter();
  const [campaign, setCampaign] = React.useState<CampaignDetail | null>(initialCampaign ?? null);
  // Existing campaigns (edit flow) are never auto-deleted on Cancel — only a
  // brand-new draft this session silently created (see the auto-create
  // effect below) and never explicitly saved/sent gets cleaned up.
  const [finalized, setFinalized] = React.useState(Boolean(initialCampaign));
  const [busy, setBusy] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [attemptedSubmit, setAttemptedSubmit] = React.useState(false);

  const [name, setName] = React.useState(initialCampaign?.name ?? '');
  const [groupId, setGroupId] = React.useState(initialCampaign?.groupId ?? settings.defaultGroupId ?? '');
  const [templateId, setTemplateId] = React.useState(initialCampaign?.templateId ?? '');
  const [headerMediaUrl, setHeaderMediaUrl] = React.useState(initialCampaign?.headerMediaUrl ?? '');
  const [mapping, setMapping] = React.useState<WhatsAppVariableMapping>(initialCampaign?.variableMapping ?? {});
  const [testPhoneNumber, setTestPhoneNumber] = React.useState(
    initialCampaign?.testPhoneNumber ?? settings.defaultTestPhoneNumber ?? '',
  );
  const [sendRate, setSendRate] = React.useState(
    initialCampaign?.sendRatePerMinute ? String(initialCampaign.sendRatePerMinute) : '',
  );

  const defaultTimezone = settings.defaultScheduleTimezone || browserTimezone();
  const [timezone, setTimezone] = React.useState(defaultTimezone);
  const [sendMode, setSendMode] = React.useState<'now' | 'schedule'>(initialCampaign?.scheduledAt ? 'schedule' : 'now');
  const initialZoned = initialCampaign?.scheduledAt ? utcIsoToZonedParts(initialCampaign.scheduledAt, defaultTimezone) : null;
  const [scheduleDate, setScheduleDate] = React.useState(initialZoned?.date ?? '');
  const [scheduleTime, setScheduleTime] = React.useState(initialZoned?.time ?? '');

  const [preview, setPreview] = React.useState<CampaignAudiencePreview | null>(null);
  const [testSent, setTestSent] = React.useState(false);
  const timezones = React.useMemo(() => listTimezones(), []);

  const approvedTemplates = React.useMemo(() => templates.filter((t) => t.status === 'APPROVED'), [templates]);
  const selectedTemplate = approvedTemplates.find((t) => t.id === templateId) ?? null;
  const requirements = React.useMemo(
    () => (selectedTemplate ? parseTemplateRequirements(selectedTemplate.components) : null),
    [selectedTemplate],
  );
  const headerFormat = React.useMemo(() => {
    const list = Array.isArray(selectedTemplate?.components) ? (selectedTemplate!.components as RawTemplateComponent[]) : [];
    const header = list.find((c) => c?.type?.toUpperCase() === 'HEADER');
    return header?.format?.toUpperCase() ?? null;
  }, [selectedTemplate]);
  const isConnected = connection?.status === 'CONNECTED';
  const selectedGroup = groups.find((g) => g.id === groupId) ?? null;

  // Keeps `mapping` filled with the same defaults the UI shows as soon as a
  // template is selected/changed — a default the user never touched still
  // gets serialized (not left as a hole), and stale slots from a previously
  // selected template are dropped.
  React.useEffect(() => {
    if (!requirements) return;
    setMapping((prev) => initializeVariableMapping(prev, requirements));
  }, [requirements]);

  const sanitizedMapping = React.useMemo(
    () => (requirements ? initializeVariableMapping(mapping, requirements) : mapping),
    [mapping, requirements],
  );
  const mappingComplete = requirements ? isVariableMappingComplete(sanitizedMapping, requirements) : true;

  // --- Auto-create the draft once the two fields the backend requires up
  // front (name, group) are both valid — mirrors what clicking "Next" used
  // to do, just without a visible step. Nothing is created before that.
  const creatingRef = React.useRef(false);
  React.useEffect(() => {
    if (campaign || creatingRef.current) return;
    if (!name.trim() || !groupId) return;
    const handle = setTimeout(async () => {
      creatingRef.current = true;
      setSaving(true);
      try {
        const result = await callApi<{ campaign: CampaignDetail }>('/campaigns/whatsapp', 'POST', {
          name: name.trim(),
          groupId,
        });
        setCampaign(result.campaign);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to save this campaign.');
      } finally {
        creatingRef.current = false;
        setSaving(false);
      }
    }, 500);
    return () => clearTimeout(handle);
  }, [name, groupId, campaign]);

  // --- Debounced auto-save for every other field, once a draft exists —
  // diffs against the last-synced snapshot so an unrelated keystroke never
  // re-sends fields that haven't changed.
  const lastSyncedRef = React.useRef<Record<string, unknown>>({});
  const draftPayload = React.useMemo(
    () => ({
      name: name.trim(),
      groupId: groupId || undefined,
      templateId: templateId || undefined,
      headerMediaUrl: headerMediaUrl.trim(),
      variableMapping: sanitizedMapping,
      testPhoneNumber: normalizeE164Input(testPhoneNumber) || testPhoneNumber,
      sendRatePerMinute: sendRate ? Number(sendRate) : undefined,
    }),
    [name, groupId, templateId, headerMediaUrl, sanitizedMapping, testPhoneNumber, sendRate],
  );

  const syncDraft = React.useCallback(
    async (extra?: Record<string, unknown>): Promise<CampaignDetail | null> => {
      if (!campaign) return null;
      const diff: Record<string, unknown> = { ...extra };
      for (const [key, value] of Object.entries(draftPayload)) {
        if (value === undefined) continue;
        if (JSON.stringify(lastSyncedRef.current[key]) !== JSON.stringify(value)) {
          diff[key] = value;
        }
      }
      if (Object.keys(diff).length === 0) return campaign;
      const result = await callApi<{ campaign: CampaignDetail }>(`/campaigns/${campaign.id}`, 'PATCH', diff);
      lastSyncedRef.current = { ...lastSyncedRef.current, ...draftPayload };
      setCampaign(result.campaign);
      return result.campaign;
    },
    [campaign, draftPayload],
  );

  React.useEffect(() => {
    if (!campaign) return;
    const handle = setTimeout(() => {
      setSaving(true);
      syncDraft()
        .catch((err) => setError(err instanceof Error ? err.message : 'Failed to save your changes.'))
        .finally(() => setSaving(false));
    }, 700);
    return () => clearTimeout(handle);
  }, [draftPayload, campaign?.id]);

  const loadAudiencePreview = React.useCallback(async (campaignId: string) => {
    try {
      const result = await callApi<{ preview: CampaignAudiencePreview }>(`/campaigns/${campaignId}/audience-preview`, 'POST');
      setPreview(result.preview);
    } catch {
      // Non-fatal — the group's own contactCount already shows a rough audience size.
    }
  }, []);

  React.useEffect(() => {
    setPreview(null);
    if (campaign?.id && groupId) {
      void loadAudiencePreview(campaign.id);
    }
  }, [campaign?.id, groupId, loadAudiencePreview]);

  const scheduledUtcIso = React.useMemo(() => {
    if (sendMode !== 'schedule' || !scheduleDate || !scheduleTime) return null;
    return zonedDateTimeToUtcIso(scheduleDate, scheduleTime, timezone);
  }, [sendMode, scheduleDate, scheduleTime, timezone]);
  const scheduleInPast = Boolean(scheduledUtcIso) && new Date(scheduledUtcIso!).getTime() <= Date.now();

  const fieldErrors: FieldErrors = {
    name: attemptedSubmit && !name.trim() ? 'Campaign name is required.' : undefined,
    groupId: attemptedSubmit && !groupId ? 'Choose an audience group.' : undefined,
    templateId: attemptedSubmit && !templateId ? 'Choose an approved template.' : undefined,
    headerMediaUrl:
      attemptedSubmit && headerFormat && headerFormat !== 'TEXT' && !headerMediaUrl.trim()
        ? 'Add a media URL for this template’s header.'
        : undefined,
    schedule:
      attemptedSubmit && sendMode === 'schedule'
        ? !scheduleDate || !scheduleTime
          ? 'Pick a date and time.'
          : scheduleInPast
            ? 'Scheduled time must be in the future.'
            : undefined
        : undefined,
  };

  const canSend =
    name.trim().length > 0 &&
    Boolean(groupId) &&
    Boolean(templateId) &&
    mappingComplete &&
    !(headerFormat && headerFormat !== 'TEXT' && !headerMediaUrl.trim()) &&
    (sendMode === 'now' || (Boolean(scheduledUtcIso) && !scheduleInPast)) &&
    isConnected;

  const testNumberValid = E164_REGEX.test(normalizeE164Input(testPhoneNumber));

  async function handleSaveDraft() {
    setError(null);
    if (!name.trim() || !groupId) {
      setAttemptedSubmit(true);
      setError('Enter a campaign name and choose an audience group first.');
      return;
    }
    setBusy(true);
    try {
      await syncDraft();
      setFinalized(true);
      router.push('/campaigns');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save this draft.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSendTest() {
    if (!campaign) return;
    setError(null);
    setBusy(true);
    try {
      await syncDraft({ testPhoneNumber: normalizeE164Input(testPhoneNumber) });
      await callApi(`/campaigns/${campaign.id}/test`, 'POST');
      setTestSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send the test message.');
    } finally {
      setBusy(false);
    }
  }

  async function handlePrimaryAction() {
    setAttemptedSubmit(true);
    setError(null);
    if (!canSend) {
      if (!isConnected) setError('Connect WhatsApp before sending or scheduling this campaign.');
      else setError('Fix the highlighted fields before continuing.');
      return;
    }
    setBusy(true);
    try {
      const saved = await syncDraft({
        scheduledAt: sendMode === 'schedule' && scheduledUtcIso ? scheduledUtcIso : '',
      });
      const target = saved ?? campaign;
      if (!target) throw new Error('This campaign has not been saved yet.');
      const result = await callApi<{ campaign: CampaignDetail }>(`/campaigns/${target.id}/send`, 'POST');
      setFinalized(true);
      router.push(`/campaigns/${result.campaign.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send or schedule this campaign.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    if (campaign && !finalized) {
      try {
        await callApi(`/campaigns/${campaign.id}`, 'DELETE');
      } catch {
        // Best-effort cleanup — never block navigation on it.
      }
    }
    router.push(initialCampaign ? `/campaigns/${initialCampaign.id}` : '/campaigns');
  }

  const previewProps = selectedTemplate
    ? resolveTemplatePreviewFromMapping(selectedTemplate.components, sanitizedMapping)
    : null;

  const primaryLabel = busy ? 'Working…' : sendMode === 'now' ? 'Send Campaign' : 'Schedule Campaign';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <button
            type="button"
            onClick={handleCancel}
            className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {initialCampaign ? 'Back to campaign' : 'Back to campaigns'}
          </button>
          <h2 className="text-xl font-semibold text-foreground">
            {initialCampaign ? `Edit "${initialCampaign.name}"` : 'New WhatsApp campaign'}
          </h2>
        </div>
        {saving ? <span className="text-xs text-muted-foreground">Saving…</span> : null}
      </div>

      {!isConnected ? (
        <Alert>
          No WhatsApp connection is configured yet — you can still build this campaign as a draft, but sending a
          test message or the real campaign is disabled until you connect WhatsApp in Settings.
        </Alert>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}

      <div className="grid gap-6 lg:grid-cols-[340px_minmax(0,1fr)_360px]">
        {/* LEFT — campaign configuration */}
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Campaign</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="wa-name">Campaign name</Label>
                <Input id="wa-name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
                {fieldErrors.name ? <p className="text-xs text-destructive">{fieldErrors.name}</p> : null}
              </div>

              <div className="space-y-1.5">
                <Label>WhatsApp connection</Label>
                {connection ? (
                  <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm">
                    <p className="font-medium text-foreground">{connection.displayPhoneNumber ?? 'Pending number'}</p>
                    <Badge variant={isConnected ? 'success' : 'warning'} className="mt-1">
                      {connection.status}
                    </Badge>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    No WhatsApp connection yet — connect one in Settings before sending.
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Audience</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="wa-group">Group</Label>
                <select
                  id="wa-group"
                  className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                  value={groupId}
                  onChange={(e) => setGroupId(e.target.value)}
                >
                  {groups.length === 0 ? <option value="">No groups yet — import contacts first</option> : null}
                  <option value="" disabled hidden>
                    Select a group
                  </option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name} ({group.contactCount})
                    </option>
                  ))}
                </select>
                {fieldErrors.groupId ? <p className="text-xs text-destructive">{fieldErrors.groupId}</p> : null}
              </div>
              {selectedGroup ? (
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <Users className="h-4 w-4 text-muted-foreground" />
                  <span className="text-foreground">
                    {preview ? preview.totalContacts : selectedGroup.contactCount} contacts targeted
                  </span>
                </div>
              ) : null}
              {preview ? (
                <div className="flex flex-wrap gap-2">
                  <Badge variant="success">{preview.eligibleRecipients} eligible</Badge>
                  <Badge variant={preview.excludedRecipients > 0 ? 'warning' : 'neutral'}>
                    {preview.excludedRecipients} excluded
                  </Badge>
                </div>
              ) : null}
              {preview && (preview.sampleEligible.length > 0 || preview.sampleExcluded.length > 0) ? (
                <details className="text-sm">
                  <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                    View sample contacts
                  </summary>
                  <div className="mt-2">
                    <AudienceSampleLists sampleEligible={preview.sampleEligible} sampleExcluded={preview.sampleExcluded} />
                  </div>
                </details>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Message delay</CardTitle>
              <CardDescription>How fast messages go out — the existing send-rate control.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              <div className="flex items-center gap-2">
                <Gauge className="h-4 w-4 text-muted-foreground" />
                <Input
                  type="number"
                  min={1}
                  max={6000}
                  placeholder={String(settings.defaultWhatsappSendRatePerMinute)}
                  value={sendRate}
                  onChange={(e) => setSendRate(e.target.value)}
                  className="max-w-[120px]"
                />
                <span className="text-sm text-muted-foreground">messages / minute</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {(() => {
                  const rate = Number(sendRate) || settings.defaultWhatsappSendRatePerMinute;
                  const seconds = rate > 0 ? Math.max(1, Math.round(60 / rate)) : 1;
                  return `~1 message every ${seconds}s. Leave blank to use the workspace default (${settings.defaultWhatsappSendRatePerMinute}/min).`;
                })()}
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Scheduling</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="inline-flex rounded-lg border border-border bg-muted/50 p-1">
                <button
                  type="button"
                  onClick={() => setSendMode('now')}
                  className={
                    'rounded-md px-3 py-1.5 text-sm font-medium transition-colors ' +
                    (sendMode === 'now' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground')
                  }
                >
                  Send now
                </button>
                <button
                  type="button"
                  onClick={() => setSendMode('schedule')}
                  className={
                    'rounded-md px-3 py-1.5 text-sm font-medium transition-colors ' +
                    (sendMode === 'schedule' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground')
                  }
                >
                  Schedule
                </button>
              </div>

              {sendMode === 'schedule' ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="wa-date">Date</Label>
                      <Input
                        id="wa-date"
                        type="date"
                        value={scheduleDate}
                        onChange={(e) => setScheduleDate(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="wa-time">Time</Label>
                      <Input
                        id="wa-time"
                        type="time"
                        value={scheduleTime}
                        onChange={(e) => setScheduleTime(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="wa-timezone">Timezone</Label>
                    <select
                      id="wa-timezone"
                      className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                      value={timezone}
                      onChange={(e) => setTimezone(e.target.value)}
                    >
                      {timezones.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </select>
                  </div>
                  {fieldErrors.schedule ? <p className="text-xs text-destructive">{fieldErrors.schedule}</p> : null}
                  {scheduledUtcIso && !scheduleInPast ? (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Clock className="h-3.5 w-3.5" />
                      Sends at {new Date(scheduledUtcIso).toLocaleString()} (your local time)
                    </p>
                  ) : null}
                </div>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-2 pt-6">
              <Button type="button" className="w-full" onClick={handlePrimaryAction} disabled={busy}>
                <Send className="h-4 w-4" />
                {primaryLabel}
              </Button>
              <Button type="button" variant="outline" className="w-full" onClick={handleSaveDraft} disabled={busy}>
                Save Draft
              </Button>
              <Button type="button" variant="ghost" className="w-full" onClick={handleCancel} disabled={busy}>
                Cancel
              </Button>
            </CardContent>
          </Card>
        </div>

        {/* CENTER — message content */}
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Message type</CardTitle>
              <CardDescription>
                WhatsApp requires a Meta-approved template to start a broadcast conversation.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <Badge variant="neutral">Template message</Badge>
              <div className="space-y-1.5">
                <Label htmlFor="wa-template">Approved template</Label>
                <select
                  id="wa-template"
                  className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                  value={templateId}
                  onChange={(e) => setTemplateId(e.target.value)}
                >
                  <option value="">Select a template</option>
                  {approvedTemplates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name} ({template.language})
                    </option>
                  ))}
                </select>
                {fieldErrors.templateId ? <p className="text-xs text-destructive">{fieldErrors.templateId}</p> : null}
                {approvedTemplates.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No approved templates yet — sync and get templates approved on the Templates page first.
                  </p>
                ) : null}
              </div>
              {headerFormat && headerFormat !== 'TEXT' ? (
                <div className="space-y-1.5">
                  <Label htmlFor="wa-header-media">Header media URL ({headerFormat.toLowerCase()})</Label>
                  <Input
                    id="wa-header-media"
                    autoComplete="off"
                    placeholder="https://…"
                    value={headerMediaUrl}
                    onChange={(e) => setHeaderMediaUrl(e.target.value)}
                  />
                  {fieldErrors.headerMediaUrl ? (
                    <p className="text-xs text-destructive">{fieldErrors.headerMediaUrl}</p>
                  ) : null}
                </div>
              ) : null}
            </CardContent>
          </Card>

          {selectedTemplate && requirements ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Message content</CardTitle>
                <CardDescription>
                  Tap a chip to fill each variable with a contact field, or use custom text for every recipient.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                <div className="rounded-lg border border-dashed border-border bg-muted/20 p-3">
                  <Textarea readOnly rows={3} value={bodyText(selectedTemplate.components)} className="resize-none border-none bg-transparent shadow-none" />
                </div>

                {requirements.headerNeedsText ? (
                  <VariableSlotEditor
                    label="Header variable"
                    value={mapping.header}
                    onChange={(source) => setMapping((prev) => ({ ...prev, header: source }))}
                    error={attemptedSubmit && !isSourceComplete(sanitizedMapping.header)}
                  />
                ) : null}
                {Array.from({ length: requirements.bodyParamCount }).map((_, index) => (
                  <VariableSlotEditor
                    key={index}
                    label={`Body variable {{${index + 1}}}`}
                    value={mapping.body?.[index]}
                    onChange={(source) =>
                      setMapping((prev) => {
                        const body = [...(prev.body ?? [])];
                        body[index] = source;
                        return { ...prev, body };
                      })
                    }
                    error={attemptedSubmit && !isSourceComplete(sanitizedMapping.body?.[index])}
                  />
                ))}
                {requirements.buttonParams.map((button) => (
                  <VariableSlotEditor
                    key={button.index}
                    label={button.label}
                    value={mapping.buttons?.find((b) => b.index === button.index)?.source}
                    onChange={(source) =>
                      setMapping((prev) => {
                        const buttons = (prev.buttons ?? []).filter((b) => b.index !== button.index);
                        buttons.push({ index: button.index, source });
                        return { ...prev, buttons };
                      })
                    }
                    error={
                      attemptedSubmit &&
                      !isSourceComplete(sanitizedMapping.buttons?.find((b) => b.index === button.index)?.source)
                    }
                  />
                ))}
                {!requirements.headerNeedsText && requirements.bodyParamCount === 0 && requirements.buttonParams.length === 0 ? (
                  <p className="text-sm text-muted-foreground">This template has no variables to fill in.</p>
                ) : null}
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="py-10 text-center text-sm text-muted-foreground">
                Select an approved template above to configure its message content.
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Test message</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex-1 space-y-1.5">
                  <Label htmlFor="wa-test-number">Test phone number (E.164)</Label>
                  <Input
                    id="wa-test-number"
                    autoComplete="off"
                    placeholder="+15551234567"
                    value={testPhoneNumber}
                    onChange={(e) => {
                      setTestPhoneNumber(e.target.value);
                      setTestSent(false);
                    }}
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleSendTest}
                  disabled={busy || !isConnected || !testNumberValid || !templateId}
                >
                  {busy ? 'Sending…' : 'Send test'}
                </Button>
              </div>
              {testSent ? (
                <p className="flex items-center gap-1.5 text-sm text-emerald-500">
                  <CheckCircle2 className="h-4 w-4" /> Test message sent.
                </p>
              ) : null}
            </CardContent>
          </Card>
        </div>

        {/* RIGHT — live preview */}
        <div className="space-y-4 lg:sticky lg:top-4 lg:self-start">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Live preview</CardTitle>
              <CardDescription>Rendered with sample contact data — never sent anywhere.</CardDescription>
            </CardHeader>
            <CardContent>
              {previewProps ? (
                <TemplatePreview {...previewProps} />
              ) : (
                <div className="flex h-56 items-center justify-center rounded-lg border border-dashed border-border text-sm text-muted-foreground">
                  Select a template to see a preview
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
