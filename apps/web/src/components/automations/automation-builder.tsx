'use client';

import * as React from 'react';
import {
  addEdge,
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Bot, Clock, MessageSquare, FileText, GitBranch, Webhook, Zap, Trash2 } from 'lucide-react';
import { Button, Input, Label, Textarea } from '@cloudvision/ui';
import {
  AUTOMATION_DELAY_UNITS,
  AUTOMATION_MAX_NODES,
  type AutomationBranch,
  type AutomationConditionOperator,
  type AutomationDelayUnit,
  type AutomationGraph,
  type AutomationGraphIssue,
  type AutomationNode,
  type AutomationNodeType,
  type AutomationTriggerOperator,
} from '@cloudvision/shared/automations';

export interface TemplateOption {
  id: string;
  name: string;
  language: string;
  status: string;
}

/** What the palette offers, in the order it is shown. */
const PALETTE: Array<{ type: AutomationNodeType; label: string; group: string }> = [
  { type: 'TRIGGER_MESSAGE_RECEIVED', label: 'Incoming Message', group: 'Trigger' },
  { type: 'CONDITION_MESSAGE_TEXT', label: 'Message Condition', group: 'Logic' },
  { type: 'ACTION_SEND_TEXT', label: 'Send Text', group: 'Actions' },
  { type: 'ACTION_SEND_TEMPLATE', label: 'Send Template', group: 'Actions' },
  { type: 'ACTION_DELAY', label: 'Delay', group: 'Actions' },
  { type: 'ACTION_AI_AGENT', label: 'AI Agent', group: 'Actions' },
  { type: 'ACTION_WEBHOOK', label: 'Webhook', group: 'Actions' },
];

const NODE_ICON: Record<AutomationNodeType, React.ComponentType<{ className?: string }>> = {
  TRIGGER_MESSAGE_RECEIVED: Zap,
  CONDITION_MESSAGE_TEXT: GitBranch,
  ACTION_SEND_TEXT: MessageSquare,
  ACTION_SEND_TEMPLATE: FileText,
  ACTION_DELAY: Clock,
  ACTION_AI_AGENT: Bot,
  ACTION_WEBHOOK: Webhook,
};

const NODE_LABEL: Record<AutomationNodeType, string> = {
  TRIGGER_MESSAGE_RECEIVED: 'Incoming Message',
  CONDITION_MESSAGE_TEXT: 'Message Condition',
  ACTION_SEND_TEXT: 'Send Text',
  ACTION_SEND_TEMPLATE: 'Send Template',
  ACTION_DELAY: 'Delay',
  ACTION_AI_AGENT: 'AI Agent',
  ACTION_WEBHOOK: 'Webhook',
};

type FlowNodeData = {
  node: AutomationNode;
  issues: AutomationGraphIssue[];
  templates: TemplateOption[];
};

function summarize(node: AutomationNode, templates: TemplateOption[]): string {
  switch (node.type) {
    case 'TRIGGER_MESSAGE_RECEIVED':
      return node.config.operator === 'any'
        ? 'Any incoming message'
        : `${node.config.operator.replace('_', ' ')} “${node.config.value ?? ''}”`;
    case 'CONDITION_MESSAGE_TEXT':
      return `${node.config.operator.replace('_', ' ')} “${node.config.value ?? ''}”`;
    case 'ACTION_SEND_TEXT':
      return node.config.text.trim() ? node.config.text.slice(0, 60) : 'No message yet';
    case 'ACTION_SEND_TEMPLATE': {
      const template = templates.find((option) => option.id === node.config.templateId);
      return template ? `${template.name} (${template.language})` : 'No template selected';
    }
    case 'ACTION_DELAY':
      return node.config.amount > 0 ? `Wait ${node.config.amount} ${node.config.unit}` : 'No delay set';
    case 'ACTION_AI_AGENT':
      return node.config.sendReply ? 'Answer from the knowledge base' : 'Draft an answer without sending';
    case 'ACTION_WEBHOOK':
      return node.config.url || 'No URL set';
    default:
      return '';
  }
}

/** One card on the canvas. Condition nodes carry two labelled outputs. */
function FlowNode({ data, selected }: NodeProps) {
  const { node, issues, templates } = data as FlowNodeData;
  const Icon = NODE_ICON[node.type];
  const isTrigger = node.type === 'TRIGGER_MESSAGE_RECEIVED';
  const isCondition = node.type === 'CONDITION_MESSAGE_TEXT';
  const hasIssue = issues.length > 0;

  return (
    <div
      data-testid={`node-${node.id}`}
      className={[
        'w-56 rounded-lg border bg-background p-3 shadow-sm',
        selected ? 'border-primary ring-2 ring-primary/30' : 'border-border',
        hasIssue ? 'border-red-500/60' : '',
      ].join(' ')}
    >
      {!isTrigger ? <Handle type="target" position={Position.Top} /> : null}
      <div className="flex items-center gap-2">
        <Icon className="h-4 w-4 text-primary" />
        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {NODE_LABEL[node.type]}
        </span>
      </div>
      <p className="mt-1 break-words text-sm text-foreground">{summarize(node, templates)}</p>
      {hasIssue ? <p className="mt-1 text-xs text-red-400">{issues[0]!.message}</p> : null}

      {isCondition ? (
        <div className="mt-2 flex justify-between text-[10px] uppercase text-muted-foreground">
          <span>Yes</span>
          <span>No</span>
        </div>
      ) : null}
      {isCondition ? (
        <>
          <Handle id="YES" type="source" position={Position.Bottom} style={{ left: '25%' }} />
          <Handle id="NO" type="source" position={Position.Bottom} style={{ left: '75%' }} />
        </>
      ) : (
        <Handle type="source" position={Position.Bottom} />
      )}
    </div>
  );
}

const nodeTypes = { automation: FlowNode };

function defaultConfig(type: AutomationNodeType): AutomationNode['config'] {
  switch (type) {
    case 'TRIGGER_MESSAGE_RECEIVED':
      return { operator: 'contains' as AutomationTriggerOperator, value: '', caseSensitive: false };
    case 'CONDITION_MESSAGE_TEXT':
      return { operator: 'contains' as AutomationConditionOperator, value: '', caseSensitive: false };
    case 'ACTION_SEND_TEXT':
      return { text: '' };
    case 'ACTION_SEND_TEMPLATE':
      return { templateId: null, bodyParameters: [], headerParameter: null };
    case 'ACTION_DELAY':
      return { amount: 10, unit: 'minutes' as AutomationDelayUnit };
    case 'ACTION_AI_AGENT':
      return { sendReply: true };
    default:
      return { url: '', body: {} };
  }
}

export interface AutomationBuilderProps {
  graph: AutomationGraph;
  templates: TemplateOption[];
  issues: AutomationGraphIssue[];
  readOnly?: boolean;
  onChange: (graph: AutomationGraph) => void;
}

/**
 * The visual flow builder. React Flow owns node positions and dragging; the
 * automation graph stays the single source of truth for everything the API
 * cares about, and every edit is pushed up through `onChange`.
 */
export function AutomationBuilder(props: AutomationBuilderProps) {
  return (
    <ReactFlowProvider>
      <BuilderCanvas {...props} />
    </ReactFlowProvider>
  );
}

function BuilderCanvas({ graph, templates, issues, readOnly = false, onChange }: AutomationBuilderProps) {
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const { fitView } = useReactFlow();

  const issuesByNode = React.useMemo(() => {
    const map = new Map<string, AutomationGraphIssue[]>();
    for (const issue of issues) {
      if (!issue.nodeId) continue;
      map.set(issue.nodeId, [...(map.get(issue.nodeId) ?? []), issue]);
    }
    return map;
  }, [issues]);

  const toFlowNodes = React.useCallback(
    (source: AutomationGraph): Node[] =>
      source.nodes.map((node) => ({
        id: node.id,
        type: 'automation',
        position: node.position,
        data: { node, issues: issuesByNode.get(node.id) ?? [], templates } satisfies FlowNodeData,
      })),
    [issuesByNode, templates],
  );

  const toFlowEdges = React.useCallback(
    (source: AutomationGraph): Edge[] =>
      source.edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.branch ?? undefined,
        label: edge.branch ?? undefined,
      })),
    [],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(toFlowNodes(graph));
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(toFlowEdges(graph));

  // Keep the canvas in step with the graph when it changes outside a drag
  // (loading, undo of a failed save, a node added from the palette).
  React.useEffect(() => {
    setNodes(toFlowNodes(graph));
    setEdges(toFlowEdges(graph));
  }, [graph, setNodes, setEdges, toFlowNodes, toFlowEdges]);

  const selected = graph.nodes.find((node) => node.id === selectedId) ?? null;

  function updateConfig(id: string, config: Record<string, unknown>) {
    onChange({
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === id ? ({ ...node, config: { ...node.config, ...config } } as AutomationNode) : node,
      ),
    });
  }

  function addNode(type: AutomationNodeType) {
    if (graph.nodes.length >= AUTOMATION_MAX_NODES) return;
    const id = `${type.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}-${Math.random().toString(36).slice(2, 7)}`;
    const node = {
      id,
      type,
      position: { x: 120 + graph.nodes.length * 40, y: 120 + graph.nodes.length * 90 },
      config: defaultConfig(type),
    } as AutomationNode;
    onChange({ ...graph, nodes: [...graph.nodes, node] });
    setSelectedId(id);
    // A node added from the palette is placed below the others, which can be
    // outside the current viewport — bring the whole graph back into view so
    // the step the user just added is actually visible.
    window.setTimeout(() => fitView({ maxZoom: 1, padding: 0.2, duration: 200 }), 0);
  }

  function removeNode(id: string) {
    onChange({
      ...graph,
      nodes: graph.nodes.filter((node) => node.id !== id),
      edges: graph.edges.filter((edge) => edge.source !== id && edge.target !== id),
    });
    setSelectedId(null);
  }

  function connect(connection: Connection) {
    if (!connection.source || !connection.target) return;
    const branch = (connection.sourceHandle as AutomationBranch | null) ?? null;
    const next = {
      ...graph,
      edges: [
        // One output per source (per branch, for a condition): connecting
        // again replaces the old edge rather than silently adding a second.
        ...graph.edges.filter((edge) => !(edge.source === connection.source && edge.branch === branch)),
        {
          id: `edge-${connection.source}-${connection.target}-${branch ?? 'next'}`,
          source: connection.source,
          target: connection.target,
          branch,
        },
      ],
    };
    onChange(next);
    setEdges((current) => addEdge(connection, current));
  }

  function persistPositions() {
    onChange({
      ...graph,
      nodes: graph.nodes.map((node) => {
        const flowNode = nodes.find((candidate) => candidate.id === node.id);
        return flowNode ? { ...node, position: flowNode.position } : node;
      }),
    });
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[180px_1fr_300px]">
      {/* Stacked below lg. On a narrow screen the palette becomes one
          horizontally scrolling row instead of ~290px of vertical space
          above the canvas, so the graph itself stays reachable. */}
      <div className="min-w-0 space-y-3" data-testid="node-palette">
        <p className="text-xs text-muted-foreground lg:hidden">
          Steps can be added and configured here; the graph is easiest to rearrange on a larger screen.
        </p>
        <div className="flex gap-3 overflow-x-auto pb-1 lg:block lg:space-y-3 lg:overflow-visible lg:pb-0">
          {['Trigger', 'Logic', 'Actions'].map((group) => (
            <div key={group} className="shrink-0 lg:shrink">
              <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{group}</p>
              <div className="flex gap-1 lg:block lg:space-y-1">
                {PALETTE.filter((entry) => entry.group === group).map((entry) => (
                  <Button
                    key={entry.type}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 justify-start lg:w-full"
                    disabled={readOnly}
                    onClick={() => addNode(entry.type)}
                  >
                    {entry.label}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="h-[520px] min-w-0 rounded-lg border border-border" data-testid="automation-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={connect}
          onNodeDragStop={persistPositions}
          onNodeClick={(_event, node) => setSelectedId(node.id)}
          onPaneClick={() => setSelectedId(null)}
          nodesDraggable={!readOnly}
          nodesConnectable={!readOnly}
          fitView
          // Without a cap, fitView zooms a one- or two-node graph to several
          // hundred percent: a brand-new automation opened with its trigger
          // filling the canvas, and a node added from the palette landed
          // outside the visible area.
          fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
          minZoom={0.2}
          maxZoom={1.5}
          proOptions={{ hideAttribution: false }}
        >
          <Background />
          <Controls />
        </ReactFlow>
      </div>

      <div className="min-w-0 space-y-3 rounded-lg border border-border p-3" data-testid="node-settings">
        {!selected ? (
          <p className="text-sm text-muted-foreground">Select a step to edit its settings.</p>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <p className="text-sm font-semibold text-foreground">{NODE_LABEL[selected.type]}</p>
              {selected.type !== 'TRIGGER_MESSAGE_RECEIVED' && !readOnly ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => removeNode(selected.id)}>
                  <Trash2 className="h-4 w-4" />
                  Delete
                </Button>
              ) : null}
            </div>

            {selected.type === 'TRIGGER_MESSAGE_RECEIVED' || selected.type === 'CONDITION_MESSAGE_TEXT' ? (
              <>
                <Label htmlFor="operator">When the message</Label>
                <select
                  id="operator"
                  className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                  value={selected.config.operator}
                  disabled={readOnly}
                  onChange={(event) => updateConfig(selected.id, { operator: event.target.value })}
                >
                  {selected.type === 'TRIGGER_MESSAGE_RECEIVED' ? <option value="any">is anything</option> : null}
                  <option value="equals">is exactly</option>
                  <option value="contains">contains</option>
                  <option value="starts_with">starts with</option>
                  {selected.type === 'CONDITION_MESSAGE_TEXT' ? (
                    <option value="not_contains">does not contain</option>
                  ) : null}
                </select>
                {selected.config.operator !== 'any' ? (
                  <>
                    <Label htmlFor="value">Text</Label>
                    <Input
                      id="value"
                      value={selected.config.value ?? ''}
                      disabled={readOnly}
                      onChange={(event) => updateConfig(selected.id, { value: event.target.value })}
                    />
                  </>
                ) : null}
              </>
            ) : null}

            {selected.type === 'ACTION_SEND_TEXT' ? (
              <>
                <Label htmlFor="text">Message</Label>
                <Textarea
                  id="text"
                  rows={5}
                  value={selected.config.text}
                  disabled={readOnly}
                  onChange={(event) => updateConfig(selected.id, { text: event.target.value })}
                />
                <p className="text-xs text-muted-foreground">
                  Only sent while the 24-hour customer-service window is open — otherwise use a template.
                </p>
              </>
            ) : null}

            {selected.type === 'ACTION_SEND_TEMPLATE' ? (
              <>
                <Label htmlFor="template">Approved template</Label>
                <select
                  id="template"
                  className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                  value={selected.config.templateId ?? ''}
                  disabled={readOnly}
                  onChange={(event) => updateConfig(selected.id, { templateId: event.target.value || null })}
                >
                  <option value="">Choose a template…</option>
                  {templates
                    .filter((template) => template.status === 'APPROVED')
                    .map((template) => (
                      <option key={template.id} value={template.id}>
                        {template.name} ({template.language})
                      </option>
                    ))}
                </select>
              </>
            ) : null}

            {selected.type === 'ACTION_DELAY' ? (
              <div className="flex gap-2">
                <div className="flex-1">
                  <Label htmlFor="amount">Wait</Label>
                  <Input
                    id="amount"
                    type="number"
                    min={1}
                    value={selected.config.amount}
                    disabled={readOnly}
                    onChange={(event) => updateConfig(selected.id, { amount: Number(event.target.value) })}
                  />
                </div>
                <div className="flex-1">
                  <Label htmlFor="unit">Unit</Label>
                  <select
                    id="unit"
                    className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                    value={selected.config.unit}
                    disabled={readOnly}
                    onChange={(event) => updateConfig(selected.id, { unit: event.target.value })}
                  >
                    {AUTOMATION_DELAY_UNITS.map((unit) => (
                      <option key={unit} value={unit}>
                        {unit}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ) : null}

            {selected.type === 'ACTION_AI_AGENT' ? (
              <>
                <p className="text-xs text-muted-foreground">
                  The AI Agent answers the message that started this run, using this workspace’s knowledge base. It never
                  replies in a conversation a human has taken over.
                </p>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={selected.config.sendReply}
                    disabled={readOnly}
                    onChange={(event) => updateConfig(selected.id, { sendReply: event.target.checked })}
                  />
                  <span>
                    Send the answer to the customer
                    <span className="block text-xs text-muted-foreground">
                      Turn this off to record what it would have said without messaging anyone.
                    </span>
                  </span>
                </label>
              </>
            ) : null}

            {selected.type === 'ACTION_WEBHOOK' ? (
              <>
                <Label htmlFor="url">POST URL</Label>
                <Input
                  id="url"
                  value={selected.config.url}
                  placeholder="https://example.com/hook"
                  disabled={readOnly}
                  onChange={(event) => updateConfig(selected.id, { url: event.target.value })}
                />
                <Label htmlFor="body">JSON body</Label>
                <Textarea
                  id="body"
                  rows={5}
                  defaultValue={JSON.stringify(selected.config.body, null, 2)}
                  disabled={readOnly}
                  onBlur={(event) => {
                    try {
                      const parsed = JSON.parse(event.target.value || '{}') as Record<string, unknown>;
                      updateConfig(selected.id, { body: parsed });
                    } catch {
                      // Left as typed; the field is re-parsed on the next blur.
                    }
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  Run details are added under an <code>automation</code> key. Private and internal addresses are refused.
                </p>
              </>
            ) : null}

            <Label htmlFor="node-id">Step id</Label>
            <Input
              id="node-id"
              value={selected.id}
              disabled
              onChange={() => undefined}
              aria-describedby="node-id-help"
            />
            <p id="node-id-help" className="text-xs text-muted-foreground">
              Used in run history. It never changes once the step is created.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
