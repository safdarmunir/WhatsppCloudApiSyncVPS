'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle } from '@cloudvision/ui';
import type { TemplateSummary } from '@cloudvision/shared';
import { componentsSummary } from '@/lib/template-requirements';
import { templateStatusReasonText, templateStatusVariant } from '@/lib/template-status-badge';
import { deriveTemplatePreviewFromComponents, TemplatePreview } from './template-preview';

export interface TemplateDetailClientProps {
  initial: TemplateSummary;
  canManage: boolean;
}

const SUBMITTABLE_STATUSES = new Set(['DRAFT', 'ERROR', 'REJECTED']);
/** Mirrors the API's own rule (templates.service.ts) — a submission-in-flight is the only status that can't be deleted. */
const NON_DELETABLE_STATUSES = new Set(['SUBMITTING']);

async function callApi<T>(path: string, method: string): Promise<T> {
  const res = await fetch(`/api/backend${path}`, { method });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

export function TemplateDetailClient({ initial, canManage }: TemplateDetailClientProps) {
  const router = useRouter();
  const [template, setTemplate] = React.useState(initial);
  const [busy, setBusy] = React.useState<'refresh' | 'submit' | 'duplicate' | 'delete' | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const preview = React.useMemo(() => deriveTemplatePreviewFromComponents(template.components), [template.components]);

  async function handleRefresh() {
    setError(null);
    setBusy('refresh');
    try {
      const result = await callApi<{ template: TemplateSummary }>(`/templates/${template.id}/refresh`, 'POST');
      setTemplate(result.template);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh status.');
    } finally {
      setBusy(null);
    }
  }

  async function handleSubmit() {
    setError(null);
    setBusy('submit');
    try {
      const result = await callApi<{ template: TemplateSummary }>(`/templates/${template.id}/submit`, 'POST');
      setTemplate(result.template);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit this template to Meta.');
    } finally {
      setBusy(null);
    }
  }

  async function handleDuplicate() {
    setError(null);
    setBusy('duplicate');
    try {
      const result = await callApi<{ template: TemplateSummary }>(`/templates/${template.id}/duplicate`, 'POST');
      router.push(`/templates/${result.template.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to duplicate this template.');
      setBusy(null);
    }
  }

  async function handleDelete() {
    const confirmMessage = template.metaTemplateId
      ? `Delete template "${template.name}"? It will be deleted from Meta and from this workspace. This action cannot be undone.`
      : `Delete the draft "${template.name}"? This cannot be undone.`;
    if (!window.confirm(confirmMessage)) return;
    setError(null);
    setBusy('delete');
    try {
      await callApi(`/templates/${template.id}`, 'DELETE');
      router.push('/templates');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete this template.');
      setBusy(null);
    }
  }

  const canSubmit = canManage && SUBMITTABLE_STATUSES.has(template.status);
  const canRefresh = Boolean(template.metaTemplateId);
  const canDelete = canManage && !NON_DELETABLE_STATUSES.has(template.status);
  const statusReasonText = templateStatusReasonText(template.statusReason);

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <Link href="/templates" className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to templates
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xl font-semibold text-foreground">{template.name}</h2>
          <Badge variant={templateStatusVariant(template.status)}>{template.status}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">
          {template.category ?? 'No category'} · {template.language} · {componentsSummary(template.components)}
        </p>
      </div>

      {error ? <Alert>{error}</Alert> : null}
      {statusReasonText ? (
        <Alert>
          <span className="font-medium">
            {template.status === 'REJECTED' ? 'Meta rejected this template: ' : 'Reason: '}
          </span>
          {statusReasonText}
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Preview</CardTitle>
        </CardHeader>
        <CardContent>
          <TemplatePreview {...preview} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p>
            Meta template ID:{' '}
            <span className="font-medium text-foreground">{template.metaTemplateId ?? 'Not submitted yet'}</span>
          </p>
          <p>
            Created: <span className="font-medium text-foreground">{new Date(template.createdAt).toLocaleString()}</span>
          </p>
          <p>
            Last synced: <span className="font-medium text-foreground">{new Date(template.lastSyncedAt).toLocaleString()}</span>
          </p>
        </CardContent>
      </Card>

      <div className="flex flex-wrap gap-2">
        {canRefresh ? (
          <Button type="button" variant="outline" onClick={handleRefresh} disabled={busy !== null}>
            <RefreshCw className={busy === 'refresh' ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
            {busy === 'refresh' ? 'Refreshing…' : 'Refresh status'}
          </Button>
        ) : null}
        {canSubmit ? (
          <Button type="button" onClick={handleSubmit} disabled={busy !== null}>
            {busy === 'submit' ? 'Submitting…' : template.status === 'DRAFT' ? 'Submit to Meta' : 'Resubmit to Meta'}
          </Button>
        ) : null}
        {canManage ? (
          <Button type="button" variant="outline" onClick={handleDuplicate} disabled={busy !== null}>
            {busy === 'duplicate' ? 'Duplicating…' : 'Duplicate'}
          </Button>
        ) : null}
        {canDelete ? (
          <Button type="button" variant="destructive" onClick={handleDelete} disabled={busy !== null}>
            {busy === 'delete' ? 'Deleting…' : 'Delete'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
