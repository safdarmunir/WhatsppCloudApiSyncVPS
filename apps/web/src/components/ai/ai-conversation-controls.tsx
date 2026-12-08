'use client';

import * as React from 'react';
import { Bot, Hand, Play } from 'lucide-react';
import { Badge, Button, Spinner } from '@cloudvision/ui';
import type { AiConversationStateView } from '@cloudvision/shared/ai-agent';

export interface AiConversationControlsProps {
  conversationId: string;
  canReply: boolean;
  /** Called after the state changes, so the thread can be re-read. */
  onChanged?: () => void;
}

/**
 * Who is answering this conversation, and the one button that changes it.
 *
 * Renders nothing at all for a workspace with no AI agent, so the Inbox looks
 * exactly as it did for everyone who does not use the feature.
 */
export function AiConversationControls({ conversationId, canReply, onChanged }: AiConversationControlsProps) {
  const [state, setState] = React.useState<AiConversationStateView | null>(null);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      const res = await fetch(`/api/backend/ai-agent/conversations/${conversationId}`);
      if (!res.ok) {
        setState(null);
        return;
      }
      setState(((await res.json()) as { state: AiConversationStateView }).state);
    } catch {
      // The Inbox must keep working whether or not the AI feature answers.
      setState(null);
    }
  }, [conversationId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  if (!state || !state.agentId) return null;

  async function act(action: 'take-over' | 'resume') {
    setBusy(true);
    try {
      const res = await fetch(`/api/backend/ai-agent/conversations/${conversationId}/${action}`, { method: 'POST' });
      if (res.ok) {
        setState(((await res.json()) as { state: AiConversationStateView }).state);
        onChanged?.();
      }
    } finally {
      setBusy(false);
    }
  }

  const label =
    state.handoverState === 'AI' ? 'AI active' : state.handoverState === 'HUMAN' ? 'Human takeover' : 'AI paused';

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="ai-conversation-controls">
      <Badge variant={state.handoverState === 'AI' ? 'success' : state.handoverState === 'HUMAN' ? 'warning' : 'neutral'}>
        <Bot className="mr-1 inline h-3 w-3" aria-hidden />
        {label}
      </Badge>
      {canReply ? (
        state.handoverState === 'AI' ? (
          <Button type="button" size="sm" variant="outline" onClick={() => act('take-over')} disabled={busy}>
            {busy ? <Spinner className="h-3.5 w-3.5" /> : <Hand className="h-3.5 w-3.5" />}
            Take over
          </Button>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={() => act('resume')} disabled={busy}>
            {busy ? <Spinner className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            Resume AI
          </Button>
        )
      ) : null}
    </div>
  );
}
