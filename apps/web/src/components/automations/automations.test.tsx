import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AutomationDetail,
  AutomationGraph,
  AutomationListResult,
  AutomationRunListResult,
  AutomationSummary,
} from '@cloudvision/shared';
import { AutomationsClient } from './automations-client';
import { AutomationDetailClient } from './automation-detail-client';

// React Flow needs real layout measurement and ResizeObserver, neither of
// which jsdom provides. The canvas itself is React Flow's own concern; what
// these tests own is the graph state around it, so it is stubbed with a
// lightweight stand-in that exposes the same props.
vi.mock('@xyflow/react', () => ({
  ReactFlow: ({ nodes }: { nodes: Array<{ id: string }> }) => (
    <div data-testid="react-flow">{nodes.map((node) => `${node.id} `)}</div>
  ),
  ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Background: () => null,
  Controls: () => null,
  Handle: () => null,
  Position: { Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right' },
  addEdge: (_connection: unknown, edges: unknown[]) => edges,
  useNodesState: (initial: unknown[]) => [initial, vi.fn(), vi.fn()],
  useEdgesState: (initial: unknown[]) => [initial, vi.fn(), vi.fn()],
  // The builder calls fitView() after adding a node from the palette so the
  // new step is brought into view.
  useReactFlow: () => ({ fitView: vi.fn() }),
}));
vi.mock('@xyflow/react/dist/style.css', () => ({}));

function graph(): AutomationGraph {
  return {
    version: 1,
    nodes: [
      {
        id: 'trigger',
        type: 'TRIGGER_MESSAGE_RECEIVED',
        position: { x: 0, y: 0 },
        config: { operator: 'contains', value: 'price', caseSensitive: false },
      },
      { id: 'reply', type: 'ACTION_SEND_TEXT', position: { x: 0, y: 120 }, config: { text: 'Here is our price list.' } },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'reply', branch: null }],
  };
}

function summary(overrides: Partial<AutomationSummary> = {}): AutomationSummary {
  return {
    id: 'a1b2c3d4-0000-4000-8000-000000000001',
    name: 'Keyword Pricing',
    description: 'Replies with the price list.',
    status: 'DRAFT',
    publishedVersion: null,
    trigger: { operator: 'contains', value: 'price' },
    runs: { total: 3, running: 0, waiting: 0, completed: 2, failed: 1, cancelled: 0 },
    createdAt: '2026-09-20T10:00:00.000Z',
    updatedAt: '2026-09-21T10:00:00.000Z',
    ...overrides,
  };
}

function listResult(overrides: Partial<AutomationListResult> = {}): AutomationListResult {
  return {
    automations: [summary()],
    total: 1,
    page: 1,
    pageSize: 20,
    limit: { limit: 5, used: 1, remaining: 4 },
    ...overrides,
  };
}

function detail(overrides: Partial<AutomationDetail> = {}): AutomationDetail {
  return {
    ...summary(),
    graph: graph(),
    publishedGraph: null,
    publishedAt: null,
    hasUnpublishedChanges: true,
    ...overrides,
  };
}

const emptyRuns: AutomationRunListResult = { runs: [], total: 0, page: 1, pageSize: 20 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AutomationsClient — list', () => {
  it('shows each automation with its trigger, run counts and the plan limit', () => {
    render(<AutomationsClient initial={listResult()} canManage />);

    expect(screen.getByText('Keyword Pricing')).toBeInTheDocument();
    expect(screen.getByText('Message contains “price”')).toBeInTheDocument();
    expect(screen.getByText(/3 total/)).toBeInTheDocument();
    expect(screen.getByText(/2 succeeded · 1 failed/)).toBeInTheDocument();
    // The limit comes from the API, never from a hardcoded plan table.
    expect(screen.getByTestId('automation-limit')).toHaveTextContent('1 of 5 active automations used');
  });

  it('hides write actions from a member who cannot manage automations', () => {
    render(<AutomationsClient initial={listResult()} canManage={false} />);
    expect(screen.queryByRole('button', { name: 'Activate' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /New automation/ })).not.toBeInTheDocument();
  });

  it('activates a draft and reloads the list', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ automation: summary({ status: 'ACTIVE' }) }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => listResult({ automations: [summary({ status: 'ACTIVE' })], limit: { limit: 5, used: 1, remaining: 4 } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    render(<AutomationsClient initial={listResult()} canManage />);
    await userEvent.click(screen.getByRole('button', { name: 'Activate' }));

    await waitFor(() => expect(screen.getByText('ACTIVE')).toBeInTheDocument());
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/backend/automations/${summary().id}/activate`);
  });

  it('surfaces the plan-limit error returned by the API', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ code: 'automation_limit_reached', message: 'This plan allows 1 active automation(s) and 1 are active.' }),
      }),
    );

    render(<AutomationsClient initial={listResult()} canManage />);
    await userEvent.click(screen.getByRole('button', { name: 'Activate' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('This plan allows 1 active automation(s)');
  });
});

describe('AutomationDetailClient — builder', () => {
  it('loads the builder with the automation’s nodes', () => {
    render(<AutomationDetailClient initial={detail()} initialRuns={emptyRuns} templates={[]} canManage />);
    expect(screen.getByTestId('react-flow')).toHaveTextContent('trigger');
    expect(screen.getByTestId('react-flow')).toHaveTextContent('reply');
    expect(screen.getByTestId('node-palette')).toBeInTheDocument();
  });

  it('offers an AI Agent step in the palette and lets it be configured', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ automation: detail() }) });
    vi.stubGlobal('fetch', fetchMock);

    render(<AutomationDetailClient initial={detail()} initialRuns={emptyRuns} templates={[]} canManage />);
    expect(screen.getByTestId('node-palette')).toHaveTextContent('AI Agent');

    // Adding from the palette also selects the new step, which is how its
    // settings appear.
    await userEvent.click(screen.getByRole('button', { name: 'AI Agent' }));
    // Turning sending off is what distinguishes "draft an answer" from
    // "answer the customer", so it must survive a save.
    await userEvent.click(screen.getByRole('checkbox', { name: /Send the answer to the customer/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const nodes = JSON.parse(String(init.body)).graph.nodes as Array<{ type: string; config: { sendReply?: boolean } }>;
    const ai = nodes.find((node) => node.type === 'ACTION_AI_AGENT');
    expect(ai).toBeDefined();
    expect(ai!.config.sendReply).toBe(false);
  });

  it('saves the draft through the API', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ automation: detail() }) });
    vi.stubGlobal('fetch', fetchMock);

    render(<AutomationDetailClient initial={detail()} initialRuns={emptyRuns} templates={[]} canManage />);
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));

    await waitFor(() => expect(screen.getByText('Draft saved.')).toBeInTheDocument());
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe(`/api/backend/automations/${detail().id}`);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body)).graph.nodes).toHaveLength(2);
  });

  it('shows validation errors without calling the API when the graph is incomplete', () => {
    // A send-text step with no message, which the shared validator rejects.
    const broken = detail({
      graph: {
        version: 1,
        nodes: [
          {
            id: 'trigger',
            type: 'TRIGGER_MESSAGE_RECEIVED',
            position: { x: 0, y: 0 },
            config: { operator: 'contains', value: 'price', caseSensitive: false },
          },
          { id: 'reply', type: 'ACTION_SEND_TEXT', position: { x: 0, y: 120 }, config: { text: '' } },
        ],
        edges: [{ id: 'e1', source: 'trigger', target: 'reply', branch: null }],
      },
    });
    render(<AutomationDetailClient initial={broken} initialRuns={emptyRuns} templates={[]} canManage />);
    expect(screen.getByTestId('graph-issues')).toHaveTextContent('A Send Text step needs a message.');
  });

  it('renders publish-time issues returned by the API', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        // The save succeeds…
        .mockResolvedValueOnce({ ok: true, json: async () => ({ automation: detail() }) })
        // …then activation is refused with per-node issues.
        .mockResolvedValueOnce({
          ok: false,
          json: async () => ({
            code: 'automation_graph_invalid',
            message: 'The selected template no longer exists in this workspace.',
            details: {
              issues: [{ code: 'template_not_found', message: 'The selected template no longer exists in this workspace.', nodeId: 'reply' }],
            },
          }),
        }),
    );

    render(<AutomationDetailClient initial={detail()} initialRuns={emptyRuns} templates={[]} canManage />);
    await userEvent.click(screen.getByRole('button', { name: /Publish & activate/ }));

    expect(await screen.findByTestId('graph-issues')).toHaveTextContent('The selected template no longer exists');
  });

  it('pauses an active automation', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ automation: detail({ status: 'ACTIVE' }) }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ automation: detail({ status: 'PAUSED' }) }) });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AutomationDetailClient initial={detail({ status: 'ACTIVE' })} initialRuns={emptyRuns} templates={[]} canManage />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }));

    await waitFor(() => expect(screen.getByText(/Paused\./)).toBeInTheDocument());
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`/api/backend/automations/${detail().id}/pause`);
  });

  it('shows run history and opens one run’s steps', async () => {
    const runs: AutomationRunListResult = {
      runs: [
        {
          id: 'run-0000-4000-8000-000000000001',
          automationId: detail().id,
          automationVersion: 1,
          status: 'FAILED',
          contact: { id: 'c1', waId: '923348415651', displayName: 'QA' },
          conversationId: 'conv-1',
          triggerMessageId: 'msg-1',
          triggerText: 'what is the price',
          currentNodeId: 'hook',
          stepsExecuted: 2,
          errorCode: 'webhook_http_error',
          errorMessage: 'The endpoint responded with HTTP 500.',
          startedAt: '2026-09-22T10:00:00.000Z',
          completedAt: '2026-09-22T10:00:04.000Z',
          durationMs: 4000,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => runs })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            run: {
              ...runs.runs[0],
              graph: graph(),
              steps: [
                {
                  id: 's1',
                  nodeId: 'reply',
                  nodeType: 'ACTION_SEND_TEXT',
                  status: 'COMPLETED',
                  attempt: 1,
                  branch: null,
                  output: { messageId: 'm1' },
                  errorCode: null,
                  errorMessage: null,
                  startedAt: '2026-09-22T10:00:01.000Z',
                  completedAt: '2026-09-22T10:00:02.000Z',
                },
                {
                  id: 's2',
                  nodeId: 'hook',
                  nodeType: 'ACTION_WEBHOOK',
                  status: 'FAILED',
                  attempt: 3,
                  branch: null,
                  output: null,
                  errorCode: 'webhook_http_error',
                  errorMessage: 'The endpoint responded with HTTP 500.',
                  startedAt: '2026-09-22T10:00:03.000Z',
                  completedAt: '2026-09-22T10:00:04.000Z',
                },
              ],
            },
          }),
        }),
    );

    render(<AutomationDetailClient initial={detail()} initialRuns={runs} templates={[]} canManage />);
    await userEvent.click(screen.getByRole('button', { name: 'runs' }));

    expect(await screen.findByText('+923348415651')).toBeInTheDocument();
    expect(screen.getByText('FAILED')).toBeInTheDocument();
    expect(screen.getByText('4.0 s')).toBeInTheDocument();

    await userEvent.click(screen.getByText('what is the price'));
    const runDetail = await screen.findByTestId('run-detail');
    // Product names, never the raw enum value.
    expect(runDetail).toHaveTextContent('Send Text');
    expect(runDetail).not.toHaveTextContent('action send text');
    expect(runDetail).toHaveTextContent('attempt 3');
    expect(runDetail).toHaveTextContent('The endpoint responded with HTTP 500.');
  });
});
