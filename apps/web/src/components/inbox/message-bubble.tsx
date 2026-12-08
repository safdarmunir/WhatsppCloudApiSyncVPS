'use client';

import * as React from 'react';
import { Bot, Check, CheckCheck, Download, FileText, TriangleAlert } from 'lucide-react';
import { cn } from '@cloudvision/ui';
import type { MessageSummary } from '@cloudvision/shared';

/**
 * One message in the thread.
 *
 * Incoming sits left on a neutral surface, outgoing sits right in the
 * CloudVision brand tint. Bubbles are sized to their content and capped by
 * viewport width so a two-word reply stays a two-word reply.
 */

export interface MessageBubbleProps {
  message: MessageSummary;
  /** Called when media finishes loading, so the thread can stay anchored. */
  onMediaLoad?: () => void;
  /** Set while this is an optimistic send the server has not confirmed yet. */
  pending?: { state: 'sending' | 'failed'; error: string | null } | null;
  /** Offered on a failed outgoing text message. */
  onRetry?: () => void;
}

const MEDIA_TYPES = new Set(['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT']);

export function MessageBubble({ message, onMediaLoad, pending = null, onRetry }: MessageBubbleProps) {
  const outgoing = message.direction === 'OUTBOUND';
  const text = message.body ?? message.caption ?? null;

  return (
    <div className={cn('flex w-full', outgoing ? 'justify-end' : 'justify-start')} data-testid="message-row">
      <div
        className="flex max-w-[88%] flex-col gap-0.5 sm:max-w-[78%] lg:max-w-[64%]"
        data-send-state={pending?.state ?? undefined}
      >
        <div
          data-testid={outgoing ? 'bubble-out' : 'bubble-in'}
          className={cn(
            'w-fit max-w-full overflow-hidden rounded-2xl text-sm shadow-sm',
            message.type === 'IMAGE' ? '' : 'px-3 py-2',
            outgoing
              ? 'rounded-br-md bg-primary/85 text-primary-foreground'
              : 'rounded-bl-md border border-border bg-card text-foreground',
          )}
        >
          <MessageContent message={message} onMediaLoad={onMediaLoad} />
          {message.type === 'IMAGE' && text ? <p className="px-3 pb-2 pt-1">{text}</p> : null}
        </div>

        <div
          className={cn(
            'flex items-center gap-1.5 px-1 text-[10px] text-muted-foreground',
            outgoing ? 'justify-end' : 'justify-start',
          )}
        >
          {message.aiGenerated ? (
            <span className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1 py-px text-primary" title="Written by the AI agent">
              <Bot className="h-2.5 w-2.5" aria-hidden />
              AI
            </span>
          ) : null}
          <time dateTime={message.createdAt}>
            {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </time>
          {outgoing ? <DeliveryState message={message} pending={pending} onRetry={onRetry} /> : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The body of a bubble.
 *
 * Every media kind gets a real visual block. A message with no renderable
 * text is never shown as raw payload or as "[no text content]" — the reader
 * is told what the attachment is instead.
 */
function MessageContent({ message, onMediaLoad }: MessageBubbleProps) {
  const text = message.body ?? message.caption ?? null;

  if (message.type === 'IMAGE') {
    return (
      <img
        // Fetched through the same-origin proxy on every render — no stored
        // or client-visible Meta media id or URL.
        src={`/api/backend/inbox/messages/${message.id}/media`}
        alt={message.caption ?? 'Image message'}
        className="max-h-80 w-full bg-muted object-cover"
        loading="lazy"
        onLoad={onMediaLoad}
        onError={onMediaLoad}
      />
    );
  }

  if (message.type === 'AUDIO') {
    return (
      <audio
        controls
        preload="none"
        className="h-9 w-56 max-w-full"
        src={`/api/backend/inbox/messages/${message.id}/media`}
        onLoadedMetadata={onMediaLoad}
      />
    );
  }

  if (message.type === 'DOCUMENT' || message.type === 'VIDEO') {
    return <AttachmentCard message={message} />;
  }

  if (text) return <p className="whitespace-pre-wrap break-words">{text}</p>;

  // A media type we cannot render inline, or media Meta no longer serves.
  if (MEDIA_TYPES.has(message.type)) return <AttachmentCard message={message} />;
  return <p className="italic opacity-70">This message has no readable content.</p>;
}

function AttachmentCard({ message }: { message: MessageSummary }) {
  const label = message.caption ?? (message.type === 'VIDEO' ? 'Video' : 'Document');
  return (
    <a
      href={`/api/backend/inbox/messages/${message.id}/media`}
      target="_blank"
      rel="noreferrer"
      className="flex items-center gap-2 no-underline"
      data-testid="attachment-card"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-black/10">
        <FileText className="h-4 w-4" aria-hidden />
      </span>
      <span className="min-w-0">
        <span className="block truncate font-medium">{label}</span>
        <span className="flex items-center gap-1 text-[10px] opacity-80">
          <Download className="h-2.5 w-2.5" aria-hidden />
          Open
        </span>
      </span>
    </a>
  );
}

/**
 * Small icons, never a status pill on every row.
 *
 * A send that is still on its way shows nothing at all — no clock, no
 * "Sending…", no dimming — so it reads as sent the moment it appears. The
 * first thing the person sees change is the ✓, or, only if the send really
 * failed, "Failed to send · Retry".
 */
function DeliveryState({
  message,
  pending,
  onRetry,
}: {
  message: MessageSummary;
  pending: MessageBubbleProps['pending'];
  onRetry?: () => void;
}) {
  if (pending?.state === 'sending') return null;
  if (pending?.state === 'failed' || message.status === 'FAILED') {
    const reason = pending?.error ?? message.safeErrorMessage ?? 'Failed to send';
    return (
      <span className="inline-flex items-center gap-1 text-red-500" data-testid="send-failed">
        <span className="inline-flex items-center gap-0.5" title={reason}>
          <TriangleAlert className="h-3 w-3" aria-hidden />
          Failed to send
        </span>
        {onRetry ? (
          <>
            <span aria-hidden>·</span>
            <button
              type="button"
              onClick={onRetry}
              className="-my-1 rounded px-1 py-1 font-medium underline underline-offset-2 hover:text-red-600"
            >
              Retry
            </button>
          </>
        ) : null}
      </span>
    );
  }
  if (message.status === 'READ') {
    return <CheckCheck className="h-3 w-3 text-primary" aria-label="Read" />;
  }
  if (message.status === 'DELIVERED') {
    return <CheckCheck className="h-3 w-3" aria-label="Delivered" />;
  }
  if (message.status === 'SENT') {
    return <Check className="h-3 w-3" aria-label="Sent" />;
  }
  // PENDING: accepted but not yet confirmed by Meta. Same rule — nothing shown.
  return null;
}

/** A quiet centred marker between days. */
export function DateSeparator({ date }: { date: string }) {
  return (
    <div className="flex justify-center py-1" data-testid="date-separator">
      <span className="rounded-full border border-border bg-card/80 px-2.5 py-0.5 text-[11px] text-muted-foreground shadow-sm backdrop-blur">
        {date}
      </span>
    </div>
  );
}

/** "Today", "Yesterday", then an explicit date. */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return 'Yesterday';
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
