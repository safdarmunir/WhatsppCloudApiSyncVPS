'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Copy, Eye, Plus, RefreshCw, Send, Trash2 } from 'lucide-react';
import {
  ActionMenu,
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
  Label,
  type ActionMenuItem,
} from '@cloudvision/ui';
import type { TemplateSummary } from '@cloudvision/shared';
import { componentsSummary, parseTemplateRequirements } from '@/lib/template-requirements';
import { templateStatusReasonText, templateStatusVariant } from '@/lib/template-status-badge';

export interface TemplatesClientProps {
  initialTemplates: TemplateSummary[];
  canSync: boolean;
  canSend: boolean;
  canManage: boolean;
}

type SyncState = { kind: 'idle' } | { kind: 'success'; message: string } | { kind: 'error'; message: string };
type SendState = { kind: 'idle' } | { kind: 'success'; message: string } | { kind: 'error'; message: string };
type RowAction = 'duplicate' | 'refresh';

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

async function callApiAction<T>(path: string, method: 'POST' | 'DELETE' = 'POST'): Promise<T> {
  const res = await fetch(`/api/backend${path}`, { method });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) {
    throw new Error(json?.message ?? 'Request failed.');
  }
  return json as T;
}

export function TemplatesClient({ initialTemplates, canSync, canSend, canManage }: TemplatesClientProps) {
  const router = useRouter();
  const [templates, setTemplates] = React.useState(initialTemplates);
  const [syncing, setSyncing] = React.useState(false);
  const [syncState, setSyncState] = React.useState<SyncState>({ kind: 'idle' });

  const [sendingTemplate, setSendingTemplate] = React.useState<TemplateSummary | null>(null);

  const [rowBusy, setRowBusy] = React.useState<{ id: string; action: RowAction } | null>(null);
  const [rowError, setRowError] = React.useState<string | null>(null);

  const [pendingDelete, setPendingDelete] = React.useState<TemplateSummary | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  async function handleSync() {
    setSyncing(true);
    setSyncState({ kind: 'idle' });
    try {
      const result = await callApi<{ templates: TemplateSummary[]; syncedCount: number }>(
        '/templates/sync',
      );
      setTemplates(result.templates);
      setSyncState({
        kind: 'success',
        message: `Synced ${result.syncedCount} template${result.syncedCount === 1 ? '' : 's'} from Meta.`,
      });
    } catch (error) {
      setSyncState({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Sync failed.',
      });
    } finally {
      setSyncing(false);
    }
  }

  async function handleRefresh(template: TemplateSummary) {
    setRowError(null);
    setRowBusy({ id: template.id, action: 'refresh' });
    try {
      const result = await callApiAction<{ template: TemplateSummary }>(`/templates/${template.id}/refresh`);
      setTemplates((prev) => prev.map((t) => (t.id === result.template.id ? result.template : t)));
    } catch (error) {
      setRowError(error instanceof Error ? error.message : 'Failed to refresh status.');
    } finally {
      setRowBusy(null);
    }
  }

  async function handleDuplicate(template: TemplateSummary) {
    setRowError(null);
    setRowBusy({ id: template.id, action: 'duplicate' });
    try {
      const result = await callApiAction<{ template: TemplateSummary }>(`/templates/${template.id}/duplicate`);
      setTemplates((prev) => [...prev, result.template].sort((a, b) => a.name.localeCompare(b.name)));
    } catch (error) {
      setRowError(error instanceof Error ? error.message : 'Failed to duplicate this template.');
    } finally {
      setRowBusy(null);
    }
  }

  function requestDelete(template: TemplateSummary) {
    setRowError(null);
    setDeleteError(null);
    setPendingDelete(template);
  }

  async function confirmDelete() {
    if (!pendingDelete || deleting) return;
    const template = pendingDelete;
    setDeleting(true);
    setDeleteError(null);
    try {
      await callApiAction(`/templates/${template.id}`, 'DELETE');
      setTemplates((prev) => prev.filter((t) => t.id !== template.id));
      if (sendingTemplate?.id === template.id) setSendingTemplate(null);
      setPendingDelete(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'Failed to delete this template.');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">Message templates</h2>
          <p className="text-sm text-muted-foreground">
            Create and submit new templates for Meta&apos;s review, or sync templates already approved on Meta.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canManage ? (
            <Link href="/templates/new">
              <Button type="button">
                <Plus className="h-4 w-4" />
                New template
              </Button>
            </Link>
          ) : null}
          {canSync ? (
            <Button type="button" variant="outline" onClick={handleSync} disabled={syncing}>
              <RefreshCw className={syncing ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
              {syncing ? 'Syncing…' : 'Sync templates'}
            </Button>
          ) : null}
        </div>
      </div>

      {syncState.kind === 'error' ? <Alert>{syncState.message}</Alert> : null}
      {syncState.kind === 'success' ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-400">
          {syncState.message}
        </div>
      ) : null}
      {rowError ? <Alert>{rowError}</Alert> : null}

      {templates.length === 0 ? (
        <EmptyState
          icon={<Send className="h-8 w-8" />}
          title="No templates yet"
          description={
            canManage
              ? 'Create a new template, or sync templates already approved on Meta.'
              : canSync
                ? 'Sync templates from Meta to see approved templates here.'
                : 'Ask a Company Admin to create or sync templates.'
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-4 py-2 font-medium">Language</th>
                <th className="px-4 py-2 font-medium">Category</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium">Created</th>
                <th className="px-4 py-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {templates.map((template) => {
                const busy = rowBusy?.id === template.id ? rowBusy.action : null;
                const anyRowBusy = rowBusy !== null;
                const isDeleting = deleting && pendingDelete?.id === template.id;
                const statusReasonText = templateStatusReasonText(template.statusReason);

                const actionItems: ActionMenuItem[] = [
                  {
                    key: 'view',
                    label: 'View',
                    icon: Eye,
                    onClick: () => router.push(`/templates/${template.id}`),
                  },
                ];
                if (canSend && template.status === 'APPROVED') {
                  actionItems.push({
                    key: 'send',
                    label: 'Send',
                    icon: Send,
                    onClick: () => setSendingTemplate(template),
                  });
                }
                if (canManage) {
                  actionItems.push({
                    key: 'duplicate',
                    label: 'Duplicate',
                    icon: Copy,
                    disabled: anyRowBusy || isDeleting,
                    onClick: () => handleDuplicate(template),
                  });
                }
                if (template.metaTemplateId) {
                  actionItems.push({
                    key: 'refresh',
                    label: 'Refresh status',
                    icon: RefreshCw,
                    disabled: anyRowBusy || isDeleting,
                    onClick: () => handleRefresh(template),
                  });
                }
                if (canManage) {
                  actionItems.push({
                    key: 'delete',
                    label: 'Delete',
                    icon: Trash2,
                    destructive: true,
                    disabled: anyRowBusy || isDeleting,
                    onClick: () => requestDelete(template),
                  });
                }

                return (
                  <tr
                    key={template.id}
                    className={`border-t border-border align-top ${isDeleting ? 'opacity-50' : ''}`}
                  >
                    <td className="px-4 py-2 font-medium text-foreground">{template.name}</td>
                    <td className="px-4 py-2 text-muted-foreground">{template.language}</td>
                    <td className="px-4 py-2 text-muted-foreground">{template.category ?? '—'}</td>
                    <td className="px-4 py-2 text-muted-foreground">{componentsSummary(template.components)}</td>
                    <td className="px-4 py-2">
                      <div className="space-y-1">
                        <Badge variant={templateStatusVariant(template.status)}>{template.status}</Badge>
                        {statusReasonText ? (
                          <p className="max-w-[16rem] text-xs text-red-400" title={statusReasonText}>
                            {statusReasonText}
                          </p>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">
                      {new Date(template.createdAt).toLocaleDateString()}
                    </td>
                    <td className="px-4 py-2">
                      {isDeleting ? (
                        <span className="text-sm text-muted-foreground">Deleting…</span>
                      ) : busy ? (
                        <span className="text-sm text-muted-foreground">
                          {busy === 'duplicate' ? 'Duplicating…' : 'Refreshing…'}
                        </span>
                      ) : (
                        <ActionMenu items={actionItems} label={`Actions for ${template.name}`} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {sendingTemplate ? (
        <SendTemplateCard template={sendingTemplate} onClose={() => setSendingTemplate(null)} />
      ) : null}

      {pendingDelete ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <Card className="w-full max-w-sm">
            <CardHeader>
              <CardTitle>Delete template &quot;{pendingDelete.name}&quot;?</CardTitle>
              <CardDescription>
                {pendingDelete.metaTemplateId
                  ? 'This template is connected to Meta. It will be deleted from Meta and from this workspace. This action cannot be undone.'
                  : 'This local draft will be permanently deleted. This action cannot be undone.'}
              </CardDescription>
            </CardHeader>
            <CardContent>{deleteError ? <Alert>{deleteError}</Alert> : null}</CardContent>
            <CardFooter className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setPendingDelete(null)}
                disabled={deleting}
              >
                Cancel
              </Button>
              <Button type="button" variant="destructive" onClick={confirmDelete} disabled={deleting}>
                {deleting ? 'Deleting…' : 'Delete'}
              </Button>
            </CardFooter>
          </Card>
        </div>
      ) : null}
    </div>
  );
}

interface SendTemplateCardProps {
  template: TemplateSummary;
  onClose: () => void;
}

function SendTemplateCard({ template, onClose }: SendTemplateCardProps) {
  const requirements = React.useMemo(() => parseTemplateRequirements(template.components), [template]);

  const [to, setTo] = React.useState('');
  const [headerText, setHeaderText] = React.useState('');
  const [bodyParams, setBodyParams] = React.useState<string[]>(
    () => Array.from({ length: requirements.bodyParamCount }, () => ''),
  );
  const [buttonParams, setButtonParams] = React.useState<Record<number, string>>({});
  const [sending, setSending] = React.useState(false);
  const [state, setState] = React.useState<SendState>({ kind: 'idle' });

  const bodyReady = bodyParams.every((value) => value.trim().length > 0);
  const headerReady = !requirements.headerNeedsText || headerText.trim().length > 0;
  const buttonsReady = requirements.buttonParams.every((btn) => (buttonParams[btn.index] ?? '').trim().length > 0);
  const canSubmit = /^\+[1-9]\d{6,14}$/.test(to.trim()) && bodyReady && headerReady && buttonsReady;

  async function handleSend() {
    setSending(true);
    setState({ kind: 'idle' });
    try {
      await callApi('/templates/send', {
        to: to.trim(),
        templateName: template.name,
        language: template.language,
        ...(requirements.headerNeedsText ? { headerParameter: headerText.trim() } : {}),
        ...(requirements.bodyParamCount > 0 ? { bodyParameters: bodyParams.map((p) => p.trim()) } : {}),
        ...(requirements.buttonParams.length > 0
          ? {
              buttonParameters: requirements.buttonParams.map((btn) => ({
                index: btn.index,
                type: 'url' as const,
                payload: (buttonParams[btn.index] ?? '').trim(),
              })),
            }
          : {}),
      });
      setState({ kind: 'success', message: `Sent to ${to.trim()}.` });
      setTo('');
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : 'Send failed.' });
    } finally {
      setSending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Send &quot;{template.name}&quot;</CardTitle>
        <CardDescription>
          Language: {template.language}. Destination must be in E.164 format, e.g. +15551234567.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.kind === 'error' ? <Alert>{state.message}</Alert> : null}
        {state.kind === 'success' ? (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-400">
            {state.message}
          </div>
        ) : null}

        <div className="space-y-1.5">
          <Label htmlFor="send-template-to">Destination number</Label>
          <Input
            id="send-template-to"
            name="send-template-to"
            placeholder="+15551234567"
            autoComplete="off"
            value={to}
            onChange={(event) => setTo(event.target.value)}
          />
        </div>

        {requirements.headerNeedsText ? (
          <div className="space-y-1.5">
            <Label htmlFor="send-template-header">Header text</Label>
            <Input
              id="send-template-header"
              name="send-template-header"
              autoComplete="off"
              value={headerText}
              onChange={(event) => setHeaderText(event.target.value)}
            />
          </div>
        ) : null}

        {bodyParams.map((value, index) => (
          <div className="space-y-1.5" key={index}>
            <Label htmlFor={`send-template-body-${index}`}>{`Body parameter {{${index + 1}}}`}</Label>
            <Input
              id={`send-template-body-${index}`}
              name={`send-template-body-${index}`}
              autoComplete="off"
              value={value}
              onChange={(event) => {
                const next = [...bodyParams];
                next[index] = event.target.value;
                setBodyParams(next);
              }}
            />
          </div>
        ))}

        {requirements.buttonParams.map((btn) => (
          <div className="space-y-1.5" key={btn.index}>
            <Label htmlFor={`send-template-button-${btn.index}`}>{btn.label}</Label>
            <Input
              id={`send-template-button-${btn.index}`}
              name={`send-template-button-${btn.index}`}
              autoComplete="off"
              value={buttonParams[btn.index] ?? ''}
              onChange={(event) =>
                setButtonParams((prev) => ({ ...prev, [btn.index]: event.target.value }))
              }
            />
          </div>
        ))}
      </CardContent>
      <CardFooter className="flex gap-2">
        <Button type="button" onClick={handleSend} disabled={sending || !canSubmit}>
          {sending ? 'Sending…' : 'Send template'}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose} disabled={sending}>
          Close
        </Button>
      </CardFooter>
    </Card>
  );
}
