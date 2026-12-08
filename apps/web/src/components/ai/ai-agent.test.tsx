import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AiAgentOverview, AiGenerationView, KnowledgeSourceView } from '@cloudvision/shared/ai-agent';
import { AiAgentClient } from './ai-agent-client';
import { AiKnowledgeClient } from './ai-knowledge-client';
import { AiHistoryClient } from './ai-history-client';
import { AiConversationControls } from './ai-conversation-controls';

const REAL_KEY = 'sk-live-should-never-be-rendered-0001';

function overview(overrides: Partial<AiAgentOverview> = {}): AiAgentOverview {
  return {
    agent: {
      id: 'agent-1',
      name: 'CloudVision Assistant',
      description: null,
      status: 'ACTIVE',
      systemInstructions: 'Be helpful.',
      tone: 'PROFESSIONAL',
      fallbackMessage: 'Let me get a colleague.',
      autoReplyEnabled: true,
      handoverEnabled: true,
      maxContextMessages: 10,
      knowledgeSources: 2,
      knowledgeChunks: 9,
      createdAt: '2026-09-23T10:00:00.000Z',
      updatedAt: '2026-09-23T10:00:00.000Z',
    },
    provider: {
      provider: 'OPENAI',
      model: 'gpt-4o-mini',
      status: 'CONNECTED',
      apiKeyMaskedHint: '••••••••0001',
      lastVerifiedAt: '2026-09-23T10:00:00.000Z',
      lastErrorCode: null,
      configured: true,
    },
    entitled: true,
    providerConfigured: true,
    usage: {
      today: { requests: 3, succeeded: 3, failed: 0, promptTokens: 120, completionTokens: 40, totalTokens: 160, averageLatencyMs: 900 },
      month: { requests: 30, succeeded: 28, failed: 2, promptTokens: 1200, completionTokens: 400, totalTokens: 1600, averageLatencyMs: 880 },
    },
    ...overrides,
  };
}

function mockFetch(handler: (url: string, init?: RequestInit) => { ok?: boolean; body?: unknown }) {
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { ok = true, body = {} } = handler(String(input), init);
    return { ok, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AI Agent — web', () => {
  // --- 38 -----------------------------------------------------------------

  it('38. shows all three providers, marks the connected one, and never renders a key', () => {
    render(<AiAgentClient initial={overview()} canManage />);

    expect(screen.getByTestId('provider-card-OPENAI')).toBeInTheDocument();
    expect(screen.getByTestId('provider-card-ANTHROPIC')).toBeInTheDocument();
    expect(screen.getByTestId('provider-card-GEMINI')).toBeInTheDocument();

    // Only the masked hint the API computed — a key is never in the DOM.
    expect(screen.getByTestId('provider-key-hint-OPENAI')).toHaveTextContent('••••••••0001');
    expect(document.body.innerHTML).not.toContain(REAL_KEY);
    expect(screen.getByTestId('agent-status')).toHaveTextContent('Active');

    // The connected provider offers no key box until "Replace key" is clicked.
    expect(document.querySelector('#key-OPENAI')).toBeNull();
    expect(screen.getByRole('button', { name: 'Replace key' })).toBeInTheDocument();
  });

  it('38b. sends a typed key once and clears it from the form afterwards', async () => {
    const user = userEvent.setup();
    const fetchSpy = mockFetch((url) => (url.endsWith('/ai-agent') ? { body: overview() } : { body: { provider: {} } }));

    render(
      <AiAgentClient
        initial={overview({
          provider: {
            provider: null,
            model: null,
                  status: 'NOT_CONFIGURED',
            apiKeyMaskedHint: null,
            lastVerifiedAt: null,
            lastErrorCode: null,
            configured: false,
          },
          providerConfigured: false,
        })}
        canManage
      />,
    );

    const keyField = screen.getByLabelText('API key', { selector: '#key-ANTHROPIC' });
    await user.type(keyField, REAL_KEY);
    await user.click(screen.getAllByRole('button', { name: 'Connect' })[1]!);

    await waitFor(() => {
      const put = fetchSpy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
      expect(put).toBeDefined();
      expect(String((put![1] as RequestInit).body)).toContain(REAL_KEY);
    });
    // Cleared from the field, so it cannot be re-submitted or read back.
    await waitFor(() => expect((keyField as HTMLInputElement).value).toBe(''));
    expect(keyField).toHaveAttribute('type', 'password');
  });

  it('38c. renders an Ollama Cloud card with a model dropdown and connects with the chosen model', async () => {
    const user = userEvent.setup();
    const OLLAMA_KEY = 'ollama-key-should-never-be-rendered-0002';
    const fetchSpy = mockFetch((url) => (url.endsWith('/ai-agent') ? { body: overview() } : { body: { provider: {} } }));

    render(
      <AiAgentClient
        initial={overview({
          provider: {
            provider: null,
            model: null,
            status: 'NOT_CONFIGURED',
            apiKeyMaskedHint: null,
            lastVerifiedAt: null,
            lastErrorCode: null,
            configured: false,
          },
          providerConfigured: false,
        })}
        canManage
      />,
    );

    const card = screen.getByTestId('provider-card-OLLAMA');
    expect(card).toHaveTextContent('Ollama Cloud');
    expect(card).toHaveTextContent('Not connected');
    expect(card).toHaveTextContent('Encrypted before storage. It is never shown again.');

    const keyField = card.querySelector('#key-OLLAMA') as HTMLInputElement;
    expect(keyField).toHaveAttribute('type', 'password');
    expect(keyField).toHaveAttribute('placeholder', 'Ollama API key');

    const modelSelect = card.querySelector('#model-OLLAMA') as HTMLSelectElement;
    expect(modelSelect.tagName).toBe('SELECT');
    expect(modelSelect.value).toBe('gemma4:31b');
    expect(Array.from(modelSelect.options).map((option) => [option.value, option.textContent])).toEqual([
      ['gemma4:31b', 'Gemma 4 31B'],
      ['gpt-oss:20b', 'GPT-OSS 20B'],
      ['gpt-oss:120b', 'GPT-OSS 120B'],
      ['nemotron-3-nano:30b', 'Nemotron 3 Nano 30B'],
      ['nemotron-3-super', 'Nemotron 3 Super'],
      ['nemotron-3-ultra', 'Nemotron 3 Ultra'],
    ]);
    // The other providers keep their free-text model field.
    expect((document.querySelector('#model-OPENAI') as HTMLElement).tagName).toBe('INPUT');

    await user.type(keyField, OLLAMA_KEY);
    await user.selectOptions(modelSelect, 'gpt-oss:120b');
    await user.click(screen.getAllByRole('button', { name: 'Connect' })[3]!);

    await waitFor(() => {
      const put = fetchSpy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
      expect(put).toBeDefined();
      expect(JSON.parse(String((put![1] as RequestInit).body))).toEqual({
        provider: 'OLLAMA',
        apiKey: OLLAMA_KEY,
        model: 'gpt-oss:120b',
      });
    });
    await waitFor(() => expect(keyField.value).toBe(''));
  });

  it('38d. a connected Ollama Cloud card shows only the masked hint', () => {
    render(
      <AiAgentClient
        initial={overview({
          provider: {
            provider: 'OLLAMA',
            model: 'nemotron-3-super',
            status: 'CONNECTED',
            apiKeyMaskedHint: '••••••••0002',
            lastVerifiedAt: '2026-10-16T10:00:00.000Z',
            lastErrorCode: null,
            configured: true,
          },
        })}
        canManage
      />,
    );
    const card = screen.getByTestId('provider-card-OLLAMA');
    expect(card).toHaveTextContent('Connected');
    expect(screen.getByTestId('provider-key-hint-OLLAMA')).toHaveTextContent('••••••••0002');
    expect(card.querySelector('#key-OLLAMA')).toBeNull();
    expect((card.querySelector('#model-OLLAMA') as HTMLSelectElement).value).toBe('nemotron-3-super');
  });

  // --- 39 -----------------------------------------------------------------

  it('39. lists knowledge sources with their status and deletes one', async () => {
    const user = userEvent.setup();
    const sources: KnowledgeSourceView[] = [
      {
        id: 'k1',
        type: 'FAQ',
        title: 'General FAQ',
        status: 'READY',
        originalFilename: null,
        chunkCount: 2,
        preview: 'Q: What are your business hours?',
        errorMessage: null,
        createdAt: '2026-09-23T10:00:00.000Z',
        updatedAt: '2026-09-23T10:00:00.000Z',
      },
      {
        id: 'k2',
        type: 'PDF',
        title: 'Scanned catalogue',
        status: 'FAILED',
        originalFilename: 'catalogue.pdf',
        chunkCount: 0,
        preview: null,
        errorMessage: 'No text could be read from this PDF.',
        createdAt: '2026-09-23T10:00:00.000Z',
        updatedAt: '2026-09-23T10:00:00.000Z',
      },
    ];
    const fetchSpy = mockFetch(() => ({ body: { sources: [sources[0]!] } }));

    render(<AiKnowledgeClient initial={sources} canManage />);

    expect(screen.getAllByTestId('knowledge-source')).toHaveLength(2);
    expect(screen.getByText('READY')).toBeInTheDocument();
    // A failed source says why, rather than sitting there silently broken.
    expect(screen.getByText('No text could be read from this PDF.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Delete Scanned catalogue' }));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/backend/ai-agent/knowledge/k2',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
    await waitFor(() => expect(screen.getAllByTestId('knowledge-source')).toHaveLength(1));
  });

  // --- 40 -----------------------------------------------------------------

  it('40. shows AI history with outcomes and a readable reason, and no prompt', () => {
    const generations: AiGenerationView[] = [
      {
        id: 'g1',
        status: 'REPLIED',
        action: 'REPLY',
        contact: { id: 'c1', waId: '15551230000', displayName: 'Aisha' },
        conversationId: 'conv-1',
        inputPreview: 'what are your business hours?',
        outputPreview: 'Monday to Saturday, 9 AM to 6 PM.',
        provider: 'OPENAI',
        model: 'gpt-4o-mini',
        promptTokens: 100,
        completionTokens: 20,
        totalTokens: 120,
        latencyMs: 1200,
        errorCode: null,
        handedOver: false,
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      {
        id: 'g2',
        status: 'HANDOVER',
        action: 'HANDOVER',
        contact: null,
        conversationId: 'conv-2',
        inputPreview: 'can I speak to someone?',
        outputPreview: null,
        provider: 'OPENAI',
        model: 'gpt-4o-mini',
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        latencyMs: null,
        errorCode: 'ai_outside_service_window',
        handedOver: true,
        createdAt: '2026-09-23T11:00:00.000Z',
      },
    ];

    render(<AiHistoryClient initial={{ generations, total: 2, page: 1, pageSize: 20 }} />);

    expect(screen.getAllByTestId('generation-row')).toHaveLength(2);
    expect(screen.getByText('Replied')).toBeInTheDocument();
    expect(screen.getByText('Handed over')).toBeInTheDocument();
    // The error code is translated, not shown raw.
    expect(screen.getByText(/More than 24 hours/)).toBeInTheDocument();
    expect(screen.queryByText(/ai_outside_service_window/)).not.toBeInTheDocument();
    // Nothing from the prompt side of the call is on this page.
    expect(document.body.innerHTML).not.toContain('KNOWLEDGE');
  });

  // --- 41 -----------------------------------------------------------------

  it('41. shows who is answering a conversation and takes over', async () => {
    const user = userEvent.setup();
    let state = { conversationId: 'conv-1', handoverState: 'AI', aiEnabled: true, agentId: 'agent-1', lastAiMessageAt: null, handoverAt: null, handoverReason: null };
    const fetchSpy = mockFetch((url, init) => {
      if ((init as RequestInit | undefined)?.method === 'POST' && url.endsWith('/take-over')) {
        state = { ...state, handoverState: 'HUMAN', aiEnabled: false };
      }
      return { body: { state } };
    });

    render(<AiConversationControls conversationId="conv-1" canReply />);

    expect(await screen.findByText('AI active')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Take over' }));

    expect(await screen.findByText('Human takeover')).toBeInTheDocument();
    // …and the button becomes the way back.
    expect(screen.getByRole('button', { name: 'Resume AI' })).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/backend/ai-agent/conversations/conv-1/take-over',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('41b. renders nothing at all for a workspace with no AI agent', async () => {
    mockFetch(() => ({
      body: {
        state: {
          conversationId: 'conv-1',
          handoverState: 'PAUSED',
          aiEnabled: false,
          agentId: null,
          lastAiMessageAt: null,
          handoverAt: null,
          handoverReason: null,
        },
      },
    }));

    const { container } = render(<AiConversationControls conversationId="conv-1" canReply />);
    await waitFor(() => expect(container.querySelector('[data-testid="ai-conversation-controls"]')).toBeNull());
  });

  // --- 42 -----------------------------------------------------------------

  it('42. a plan without the AI Agent sees an upgrade prompt and no provider fields', () => {
    render(<AiAgentClient initial={overview({ entitled: false })} canManage />);

    expect(screen.getByText(/not part of your current plan/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/subscription');
    expect(screen.queryByTestId('provider-card-OPENAI')).not.toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it('42b. a member without manage permission can look but not change anything', () => {
    render(<AiAgentClient initial={overview()} canManage={false} />);

    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save agent' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause agent' })).not.toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });
});
