'use client';

import * as React from 'react';
import Link from 'next/link';
import { Workflow, Plus } from 'lucide-react';
import { Alert, Badge, Button, EmptyState, Spinner } from '@cloudvision/ui';
import type { AutomationListResult, AutomationStatus, AutomationSummary } from '@cloudvision/shared/automations';

const STATUS_BADGE: Record<AutomationStatus, 'neutral' | 'success' | 'warning' | 'primary'> = {
  DRAFT: 'neutral',
  ACTIVE: 'success',
  PAUSED: 'warning',
  ARCHIVED: 'neutral',
};

type RowAction = 'activate' | 'pause' | 'duplicate' | 'archive';

async function callAction<T>(path: string): Promise<T> {
  const res = await fetch(`/api/backend${path}`, { method: 'POST', headers: { 'content-type': 'application/json' } });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

function triggerLabel(automation: AutomationSummary): string {
  if (!automation.trigger) return 'No trigger';
  const { operator, value } = automation.trigger;
  if (operator === 'any') return 'Any incoming message';
  const label = operator === 'equals' ? 'is' : operator === 'starts_with' ? 'starts with' : 'contains';
  return `Message ${label} “${value ?? ''}”`;
}

export interface AutomationsClientProps {
  initial: AutomationListResult;
  canManage: boolean;
}

export function AutomationsClient({ initial, canManage }: AutomationsClientProps) {
  const [result, setResult] = React.useState(initial);
  const [busy, setBusy] = React.useState<{ id: string; action: RowAction } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  const reload = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/backend/automations');
      if (res.ok) setResult((await res.json()) as AutomationListResult);
    } finally {
      setLoading(false);
    }
  }, []);

  async function act(automation: AutomationSummary, action: RowAction) {
    setError(null);
    setBusy({ id: automation.id, action });
    try {
      const path =
        action === 'duplicate' ? `/automations/${automation.id}/duplicate` : `/automations/${automation.id}/${action}`;
      await callAction(path);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That action could not be completed.');
    } finally {
      setBusy(null);
    }
  }

  const { limit } = result;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">Automations</h2>
          <p className="text-sm text-muted-foreground">
            Reply to incoming WhatsApp messages automatically — no one has to be watching the Inbox.
          </p>
        </div>
        {canManage ? (
          <Link href="/automations/new">
            <Button type="button">
              <Plus className="h-4 w-4" />
              New automation
            </Button>
          </Link>
        ) : null}
      </div>

      {/* Straight from the plan, never hardcoded in the frontend. */}
      <p className="text-sm text-muted-foreground" data-testid="automation-limit">
        {limit.used} of {limit.limit} active automations used
        {limit.remaining === 0 && limit.limit > 0 ? ' — pause one to activate another.' : '.'}
      </p>

      {error ? <Alert>{error}</Alert> : null}

      {result.automations.length === 0 ? (
        <EmptyState
          icon={<Workflow className="h-8 w-8" />}
          title="No automations yet"
          description="Create one to answer common questions — a price request, a demo enquiry — the moment they arrive."
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border">
          {/* On a narrow screen the columns would squeeze to a word per line,
              so the table keeps a readable width and this container scrolls. */}
          <table className="w-full min-w-[880px] text-sm">
            <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Trigger</th>
                <th className="px-4 py-3">Runs</th>
                <th className="px-4 py-3">Updated</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {result.automations.map((automation) => (
                <tr key={automation.id} className="border-t border-border">
                  <td className="min-w-[220px] px-4 py-3">
                    <Link href={`/automations/${automation.id}`} className="font-medium text-foreground hover:underline">
                      {automation.name}
                    </Link>
                    {automation.description ? (
                      <p className="text-xs text-muted-foreground">{automation.description}</p>
                    ) : null}
                  </td>
                  <td className="px-4 py-3">
                    <Badge variant={STATUS_BADGE[automation.status]}>{automation.status}</Badge>
                  </td>
                  <td className="min-w-[180px] px-4 py-3 text-muted-foreground">{triggerLabel(automation)}</td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {automation.runs.total} total
                    {automation.runs.total > 0 ? (
                      <span className="block whitespace-nowrap text-xs">
                        {automation.runs.completed} succeeded · {automation.runs.failed} failed
                      </span>
                    ) : null}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                    {new Date(automation.updatedAt).toLocaleString()}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-2">
                      <Link href={`/automations/${automation.id}`}>
                        <Button type="button" variant="ghost" size="sm">
                          Edit
                        </Button>
                      </Link>
                      {canManage && automation.status !== 'ARCHIVED' ? (
                        <>
                          {automation.status === 'ACTIVE' ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy?.id === automation.id}
                              onClick={() => void act(automation, 'pause')}
                            >
                              Pause
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy?.id === automation.id}
                              onClick={() => void act(automation, 'activate')}
                            >
                              Activate
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy?.id === automation.id}
                            onClick={() => void act(automation, 'duplicate')}
                          >
                            Duplicate
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy?.id === automation.id}
                            onClick={() => void act(automation, 'archive')}
                          >
                            Archive
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {loading ? <Spinner /> : null}
    </div>
  );
}
