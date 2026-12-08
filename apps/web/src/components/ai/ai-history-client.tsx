'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowLeft, History, MessageSquareOff } from 'lucide-react';
import { Badge, Button, EmptyState, Spinner } from '@cloudvision/ui';
import { AI_ERROR_MESSAGES, type AiGenerationStatus, type AiGenerationView } from '@cloudvision/shared/ai-agent';

const STATUS_VARIANT: Record<AiGenerationStatus, 'neutral' | 'success' | 'warning' | 'danger'> = {
  PENDING: 'neutral',
  REPLIED: 'success',
  NO_REPLY: 'neutral',
  SKIPPED: 'neutral',
  HANDOVER: 'warning',
  FAILED: 'danger',
};

const STATUS_LABEL: Record<AiGenerationStatus, string> = {
  PENDING: 'In progress',
  REPLIED: 'Replied',
  NO_REPLY: 'No reply sent',
  SKIPPED: 'Skipped',
  HANDOVER: 'Handed over',
  FAILED: 'Failed',
};

export interface AiHistoryClientProps {
  initial: { generations: AiGenerationView[]; total: number; page: number; pageSize: number };
}

/**
 * What the agent did, in the workspace's own words.
 *
 * Only previews are shown, never the prompt that was sent to the provider:
 * the API does not return one, so a support screenshot of this page cannot
 * leak knowledge, instructions or credentials.
 */
/** Sub-second answers read better in milliseconds than as "0.0s". */
function formatLatency(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function AiHistoryClient({ initial }: AiHistoryClientProps) {
  const [result, setResult] = React.useState(initial);
  const [loading, setLoading] = React.useState(false);

  async function load(page: number) {
    setLoading(true);
    try {
      const res = await fetch(`/api/backend/ai-agent/generations?page=${page}`);
      if (res.ok) setResult((await res.json()) as AiHistoryClientProps['initial']);
    } finally {
      setLoading(false);
    }
  }

  const lastPage = Math.max(1, Math.ceil(result.total / Math.max(1, result.pageSize)));

  return (
    <div className="space-y-6">
      <div>
        <Link href="/ai-agent" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Back to AI Agent
        </Link>
        <h2 className="mt-2 flex items-center gap-2 text-xl font-semibold text-foreground">
          <History className="h-5 w-5" aria-hidden />
          AI history
        </h2>
        <p className="text-sm text-muted-foreground">Every answer the agent produced, and what happened to it.</p>
      </div>

      {result.generations.length === 0 ? (
        <EmptyState
          icon={<MessageSquareOff className="h-8 w-8" />}
          title="The agent has not answered anything yet"
          description="Once it replies to a customer, every answer appears here."
        />
      ) : (
        <>
          {/* A table on wide screens, stacked cards on a phone. */}
          <div className="space-y-2">
            {result.generations.map((entry) => (
              <div key={entry.id} data-testid="generation-row" className="rounded-lg border border-border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={STATUS_VARIANT[entry.status]}>{STATUS_LABEL[entry.status]}</Badge>
                    <span className="text-sm font-medium text-foreground">
                      {entry.contact?.displayName ?? (entry.contact ? `+${entry.contact.waId}` : 'Unknown contact')}
                    </span>
                  </div>
                  <span className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString()}</span>
                </div>

                <dl className="mt-2 space-y-1 text-sm">
                  <div className="flex gap-2">
                    <dt className="shrink-0 text-muted-foreground">Asked</dt>
                    <dd className="text-foreground">{entry.inputPreview ?? '—'}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="shrink-0 text-muted-foreground">Answered</dt>
                    <dd className="text-foreground">{entry.outputPreview ?? '—'}</dd>
                  </div>
                </dl>

                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  {/* Some outcomes are decided in code before any provider is
                      consulted (an explicit request for a person, a closed
                      24-hour window), and those rows carry the placeholder the
                      API writes at creation — showing it would be noise. */}
                  {entry.provider === 'PENDING' ? (
                    <span>Decided without calling the provider</span>
                  ) : (
                    <span>
                      {entry.provider} · {entry.model}
                    </span>
                  )}
                  {entry.totalTokens ? <span>{entry.totalTokens.toLocaleString()} tokens</span> : null}
                  {entry.latencyMs ? <span>{formatLatency(entry.latencyMs)}</span> : null}
                  {entry.errorCode ? (
                    <span className="text-red-400">
                      {AI_ERROR_MESSAGES[entry.errorCode as keyof typeof AI_ERROR_MESSAGES] ?? entry.errorCode}
                    </span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>

          {lastPage > 1 ? (
            <div className="flex items-center justify-between gap-2">
              <Button type="button" variant="outline" size="sm" disabled={result.page <= 1 || loading} onClick={() => load(result.page - 1)}>
                Previous
              </Button>
              <span className="text-xs text-muted-foreground">
                {loading ? <Spinner className="h-3.5 w-3.5" /> : `Page ${result.page} of ${lastPage}`}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={result.page >= lastPage || loading}
                onClick={() => load(result.page + 1)}
              >
                Next
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
