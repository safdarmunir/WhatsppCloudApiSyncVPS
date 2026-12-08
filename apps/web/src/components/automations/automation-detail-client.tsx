'use client';

import * as React from 'react';
import Link from 'next/link';
import { Alert, Badge, Button, Input, Label, Spinner, Textarea } from '@cloudvision/ui';
import {
  AUTOMATION_NODE_LABELS,
  validateAutomationGraph,
  type AutomationDetail,
  type AutomationGraph,
  type AutomationGraphIssue,
  type AutomationRunDetail,
  type AutomationRunListResult,
  type AutomationRunSummary,
  type AutomationStatus,
} from '@cloudvision/shared/automations';
import { AutomationBuilder, type TemplateOption } from './automation-builder';

const STATUS_BADGE: Record<AutomationStatus, 'neutral' | 'success' | 'warning' | 'primary'> = {
  DRAFT: 'neutral',
  ACTIVE: 'success',
  PAUSED: 'warning',
  ARCHIVED: 'neutral',
};

const RUN_BADGE: Record<string, 'neutral' | 'success' | 'warning' | 'danger' | 'primary'> = {
  RUNNING: 'primary',
  WAITING: 'warning',
  COMPLETED: 'success',
  FAILED: 'danger',
  CANCELLED: 'neutral',
};

type Tab = 'overview' | 'runs' | 'settings';

interface ApiError extends Error {
  issues?: AutomationGraphIssue[];
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/backend${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const json = (await res.json().catch(() => null)) as
    | (T & { message?: string; details?: { issues?: AutomationGraphIssue[] } })
    | null;
  if (!res.ok) {
    const error = new Error(json?.message ?? 'Request failed.') as ApiError;
    error.issues = json?.details?.issues;
    throw error;
  }
  return json as T;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export interface AutomationDetailClientProps {
  initial: AutomationDetail;
  initialRuns: AutomationRunListResult;
  templates: TemplateOption[];
  canManage: boolean;
}

export function AutomationDetailClient({ initial, initialRuns, templates, canManage }: AutomationDetailClientProps) {
  const [automation, setAutomation] = React.useState(initial);
  const [graph, setGraph] = React.useState<AutomationGraph>(initial.graph);
  const [name, setName] = React.useState(initial.name);
  const [description, setDescription] = React.useState(initial.description ?? '');
  const [tab, setTab] = React.useState<Tab>('overview');
  const [issues, setIssues] = React.useState<AutomationGraphIssue[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [runs, setRuns] = React.useState(initialRuns);
  const [openRun, setOpenRun] = React.useState<AutomationRunDetail | null>(null);

  // Structural problems are shown while editing, before any request — the
  // API re-runs the same rules (plus template/URL checks) on publish.
  const localIssues = React.useMemo(() => validateAutomationGraph(graph), [graph]);
  const shownIssues = issues.length > 0 ? issues : localIssues;

  async function save(): Promise<boolean> {
    setBusy(true);
    setError(null);
    setNotice(null);
    setIssues([]);
    try {
      const { automation: saved } = await call<{ automation: AutomationDetail }>(`/automations/${automation.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, description: description || null, graph }),
      });
      setAutomation(saved);
      setNotice('Draft saved.');
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The draft could not be saved.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function act(action: 'publish' | 'activate' | 'pause' | 'archive' | 'cancel-runs') {
    if (!(await save())) return;
    setBusy(true);
    setError(null);
    try {
      if (action === 'cancel-runs') {
        const result = await call<{ cancelled: number }>(`/automations/${automation.id}/cancel-runs`, { method: 'POST' });
        setNotice(`${result.cancelled} run(s) cancelled.`);
        await reloadRuns();
      } else {
        const { automation: updated } = await call<{ automation: AutomationDetail }>(
          `/automations/${automation.id}/${action}`,
          { method: 'POST' },
        );
        setAutomation(updated);
        setGraph(updated.graph);
        setNotice(
          action === 'activate'
            ? 'Activated. New matching messages will start runs.'
            : action === 'pause'
              ? 'Paused. Runs already in flight will finish.'
              : action === 'archive'
                ? 'Archived. History is kept.'
                : 'Published.',
        );
      }
    } catch (cause) {
      const failure = cause as ApiError;
      setError(failure.message);
      if (failure.issues?.length) setIssues(failure.issues);
    } finally {
      setBusy(false);
    }
  }

  const reloadRuns = React.useCallback(async () => {
    const result = await call<AutomationRunListResult>(`/automations/${automation.id}/runs`);
    setRuns(result);
    // Keep the header's "N run(s)" in step with the table: without this it
    // still read "0 run(s)" next to a table listing a completed run.
    setAutomation((current) =>
      current.runs.total === result.total ? current : { ...current, runs: { ...current.runs, total: result.total } },
    );
  }, [automation.id]);

  async function showRun(run: AutomationRunSummary) {
    const { run: detail } = await call<{ run: AutomationRunDetail }>(`/automations/${automation.id}/runs/${run.id}`);
    setOpenRun(detail);
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-semibold text-foreground">{automation.name}</h2>
            <Badge variant={STATUS_BADGE[automation.status]}>{automation.status}</Badge>
            {/* Only meaningful once something has been published — a draft
                that has never been published is already labelled DRAFT. */}
            {automation.hasUnpublishedChanges && automation.publishedVersion ? (
              <Badge variant="warning">Unpublished changes</Badge>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">
            {automation.publishedVersion ? `Published version ${automation.publishedVersion}` : 'Never published'} ·{' '}
            {automation.runs.total} run(s)
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/automations">
            <Button type="button" variant="ghost">
              Back
            </Button>
          </Link>
          {canManage ? (
            <>
              <Button type="button" variant="outline" disabled={busy} onClick={() => void save()}>
                Save draft
              </Button>
              {automation.status === 'ACTIVE' ? (
                <Button type="button" variant="outline" disabled={busy} onClick={() => void act('pause')}>
                  Pause
                </Button>
              ) : (
                <Button type="button" disabled={busy} onClick={() => void act('activate')}>
                  Publish &amp; activate
                </Button>
              )}
            </>
          ) : null}
        </div>
      </div>

      {error ? <Alert>{error}</Alert> : null}
      {notice ? <p className="text-sm text-emerald-400">{notice}</p> : null}
      {shownIssues.length > 0 ? (
        <Alert>
          <p className="font-medium">This automation cannot be activated yet:</p>
          <ul className="mt-1 list-disc pl-5" data-testid="graph-issues">
            {shownIssues.map((issue, index) => (
              <li key={`${issue.code}-${index}`}>{issue.message}</li>
            ))}
          </ul>
        </Alert>
      ) : null}

      <div className="flex gap-2 border-b border-border">
        {(['overview', 'runs', 'settings'] as Tab[]).map((entry) => (
          <button
            key={entry}
            type="button"
            onClick={() => {
              setTab(entry);
              if (entry === 'runs') void reloadRuns();
            }}
            className={`px-3 py-2 text-sm capitalize ${
              tab === entry ? 'border-b-2 border-primary font-medium text-foreground' : 'text-muted-foreground'
            }`}
          >
            {entry}
          </button>
        ))}
      </div>

      {tab === 'overview' ? (
        <AutomationBuilder
          graph={graph}
          templates={templates}
          issues={shownIssues}
          readOnly={!canManage}
          onChange={(next) => {
            setGraph(next);
            setIssues([]);
          }}
        />
      ) : null}

      {tab === 'runs' ? (
        <div className="space-y-4">
          {runs.runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">No runs yet. They appear here as messages come in.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border">
              {/* See the list table: natural widths, scrolling container. */}
              <table className="w-full min-w-[680px] text-sm">
                <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">Started</th>
                    <th className="px-4 py-3">Contact</th>
                    <th className="px-4 py-3">Trigger</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Current / last step</th>
                    <th className="px-4 py-3">Duration</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.runs.map((run) => (
                    <tr
                      key={run.id}
                      className="cursor-pointer border-t border-border hover:bg-muted/30"
                      onClick={() => void showRun(run)}
                    >
                      <td className="whitespace-nowrap px-4 py-3">{new Date(run.startedAt).toLocaleString()}</td>
                      <td className="whitespace-nowrap px-4 py-3">{run.contact ? `+${run.contact.waId}` : '—'}</td>
                      <td
                        className="max-w-[240px] truncate px-4 py-3 text-muted-foreground"
                        title={run.triggerText ?? undefined}
                      >
                        {run.triggerText ?? '—'}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={RUN_BADGE[run.status] ?? 'neutral'}>{run.status}</Badge>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{run.currentNodeId ?? '—'}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{formatDuration(run.durationMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {openRun ? (
            <div className="rounded-lg border border-border p-4" data-testid="run-detail">
              <div className="flex items-center justify-between">
                <p className="font-medium text-foreground">Run {openRun.id.slice(0, 8)}</p>
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpenRun(null)}>
                  Close
                </Button>
              </div>
              {openRun.errorMessage ? <p className="mt-1 text-sm text-red-400">{openRun.errorMessage}</p> : null}
              <ol className="mt-3 space-y-2">
                {openRun.steps.map((step) => (
                  <li key={step.id} className="flex items-start gap-2 text-sm">
                    <span className={step.status === 'FAILED' ? 'text-red-400' : 'text-emerald-400'}>
                      {step.status === 'FAILED' ? '✕' : '✓'}
                    </span>
                    <div>
                      <p className="text-foreground">
                        {AUTOMATION_NODE_LABELS[step.nodeType] ?? step.nodeType}
                        {step.branch ? ` — ${step.branch}` : ''}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {new Date(step.startedAt).toLocaleString()}
                        {step.attempt > 1 ? ` · attempt ${step.attempt}` : ''}
                        {step.errorMessage ? ` · ${step.errorMessage}` : ''}
                      </p>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === 'settings' ? (
        <div className="max-w-lg space-y-3">
          <div>
            <Label htmlFor="name">Name</Label>
            <Input id="name" value={name} disabled={!canManage} onChange={(event) => setName(event.target.value)} />
          </div>
          <div>
            <Label htmlFor="description">Description</Label>
            <Textarea
              id="description"
              rows={3}
              value={description}
              disabled={!canManage}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          {canManage ? (
            <div className="flex flex-wrap gap-2 pt-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => void save()}>
                Save
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => void act('cancel-runs')}>
                Cancel active runs
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => void act('archive')}>
                Archive
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {busy ? <Spinner /> : null}
    </div>
  );
}
