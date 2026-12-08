import { z } from 'zod';

/**
 * Automations (Flow Builder): a durable, versioned graph that runs when an
 * inbound WhatsApp message matches its trigger.
 *
 * This module is the single contract shared by apps/api (validation,
 * execution) and apps/web (builder, run history). The graph lives in
 * `AutomationVersion.graphDefinition` as JSON, so every rule about what a
 * valid graph is belongs here rather than in either app.
 */

export const AUTOMATION_STATUSES = ['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED'] as const;
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number];

export const AUTOMATION_RUN_STATUSES = ['RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELLED'] as const;
export type AutomationRunStatus = (typeof AUTOMATION_RUN_STATUSES)[number];

export const AUTOMATION_STEP_STATUSES = ['RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED'] as const;
export type AutomationStepStatus = (typeof AUTOMATION_STEP_STATUSES)[number];

export const AUTOMATION_NODE_TYPES = [
  'TRIGGER_MESSAGE_RECEIVED',
  'CONDITION_MESSAGE_TEXT',
  'ACTION_SEND_TEXT',
  'ACTION_SEND_TEMPLATE',
  'ACTION_DELAY',
  'ACTION_WEBHOOK',
  'ACTION_AI_AGENT',
] as const;
export type AutomationNodeType = (typeof AUTOMATION_NODE_TYPES)[number];

/** The one node type that starts a run; every other type is executable. */
export const AUTOMATION_TRIGGER_NODE_TYPE = 'TRIGGER_MESSAGE_RECEIVED';

/** Trigger matching. `any` fires on every inbound message. */
export const AUTOMATION_TRIGGER_OPERATORS = ['any', 'equals', 'contains', 'starts_with'] as const;
export type AutomationTriggerOperator = (typeof AUTOMATION_TRIGGER_OPERATORS)[number];

/** Condition operators. A superset of the trigger's, plus the negative form. */
export const AUTOMATION_CONDITION_OPERATORS = ['equals', 'contains', 'starts_with', 'not_contains'] as const;
export type AutomationConditionOperator = (typeof AUTOMATION_CONDITION_OPERATORS)[number];

/** A condition node has exactly these two outputs. */
export const AUTOMATION_BRANCHES = ['YES', 'NO'] as const;
export type AutomationBranch = (typeof AUTOMATION_BRANCHES)[number];

export const AUTOMATION_DELAY_UNITS = ['minutes', 'hours', 'days'] as const;
export type AutomationDelayUnit = (typeof AUTOMATION_DELAY_UNITS)[number];

// --- limits ---------------------------------------------------------------

/** Loop protection: the most steps one run may execute before it is failed. */
export const AUTOMATION_MAX_STEPS_PER_RUN = 100;
/** Publish-time bound on graph size. */
export const AUTOMATION_MAX_NODES = 50;
/** Longest single DELAY node, in minutes (30 days). */
export const AUTOMATION_MAX_DELAY_MINUTES = 30 * 24 * 60;
export const AUTOMATION_MAX_TEXT_LENGTH = 4096;
export const AUTOMATION_NAME_MAX_LENGTH = 120;

const DELAY_UNIT_MINUTES: Record<AutomationDelayUnit, number> = { minutes: 1, hours: 60, days: 24 * 60 };

export function delayToMinutes(amount: number, unit: AutomationDelayUnit): number {
  return amount * DELAY_UNIT_MINUTES[unit];
}

/**
 * Node ids are authored by the builder and end up inside BullMQ job ids, so
 * they are restricted to characters that are safe there (see
 * assertValidCustomJobId in apps/api: no ':').
 */
export const AUTOMATION_NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// --- graph shape ----------------------------------------------------------

const nodeIdSchema = z
  .string()
  .regex(AUTOMATION_NODE_ID_PATTERN, 'Node ids may use letters, numbers, "-" and "_" only (max 64 characters).');

const positionSchema = z.object({ x: z.number().finite(), y: z.number().finite() });

const triggerConfigSchema = z.object({
  operator: z.enum(AUTOMATION_TRIGGER_OPERATORS),
  /** Required for every operator but `any`; validated in validateAutomationGraph. */
  value: z.string().max(AUTOMATION_MAX_TEXT_LENGTH).optional(),
  caseSensitive: z.boolean().default(false),
});

const conditionConfigSchema = z.object({
  operator: z.enum(AUTOMATION_CONDITION_OPERATORS),
  value: z.string().max(AUTOMATION_MAX_TEXT_LENGTH).optional(),
  caseSensitive: z.boolean().default(false),
});

const sendTextConfigSchema = z.object({
  text: z.string().max(AUTOMATION_MAX_TEXT_LENGTH).default(''),
});

const sendTemplateConfigSchema = z.object({
  /** A WhatsAppTemplate id in this workspace. Existence/APPROVED is checked at publish. */
  templateId: z.string().uuid().nullable().default(null),
  /** Static values for the template's {{1}}, {{2}}, … placeholders. */
  bodyParameters: z.array(z.string().max(1024)).max(20).default([]),
  headerParameter: z.string().max(1024).nullable().default(null),
});

const delayConfigSchema = z.object({
  amount: z.number().int().default(0),
  unit: z.enum(AUTOMATION_DELAY_UNITS).default('minutes'),
});

const aiAgentConfigSchema = z.object({
  /** False generates and records an answer without sending it to the customer. */
  sendReply: z.boolean().default(true),
});

const webhookConfigSchema = z.object({
  url: z.string().max(2048).default(''),
  /** JSON object sent as the POST body. Never merged with secrets. */
  body: z.record(z.unknown()).default({}),
});

const nodeSchema = z.discriminatedUnion('type', [
  z.object({
    id: nodeIdSchema,
    type: z.literal('TRIGGER_MESSAGE_RECEIVED'),
    position: positionSchema,
    config: triggerConfigSchema,
  }),
  z.object({
    id: nodeIdSchema,
    type: z.literal('CONDITION_MESSAGE_TEXT'),
    position: positionSchema,
    config: conditionConfigSchema,
  }),
  z.object({ id: nodeIdSchema, type: z.literal('ACTION_SEND_TEXT'), position: positionSchema, config: sendTextConfigSchema }),
  z.object({
    id: nodeIdSchema,
    type: z.literal('ACTION_SEND_TEMPLATE'),
    position: positionSchema,
    config: sendTemplateConfigSchema,
  }),
  z.object({ id: nodeIdSchema, type: z.literal('ACTION_DELAY'), position: positionSchema, config: delayConfigSchema }),
  z.object({ id: nodeIdSchema, type: z.literal('ACTION_WEBHOOK'), position: positionSchema, config: webhookConfigSchema }),
  z.object({ id: nodeIdSchema, type: z.literal('ACTION_AI_AGENT'), position: positionSchema, config: aiAgentConfigSchema }),
]);

const edgeSchema = z.object({
  id: z.string().min(1).max(128),
  source: nodeIdSchema,
  target: nodeIdSchema,
  /** Set only on edges leaving a condition node. */
  branch: z.enum(AUTOMATION_BRANCHES).nullable().default(null),
});

export const AUTOMATION_GRAPH_VERSION = 1;

export const automationGraphSchema = z.object({
  version: z.literal(AUTOMATION_GRAPH_VERSION).default(AUTOMATION_GRAPH_VERSION),
  nodes: z.array(nodeSchema).max(200),
  edges: z.array(edgeSchema).max(400),
});

export type AutomationGraph = z.output<typeof automationGraphSchema>;
export type AutomationNode = AutomationGraph['nodes'][number];
export type AutomationEdge = AutomationGraph['edges'][number];
export type AutomationTriggerConfig = z.output<typeof triggerConfigSchema>;
export type AutomationConditionConfig = z.output<typeof conditionConfigSchema>;
export type AutomationSendTextConfig = z.output<typeof sendTextConfigSchema>;
export type AutomationSendTemplateConfig = z.output<typeof sendTemplateConfigSchema>;
export type AutomationDelayConfig = z.output<typeof delayConfigSchema>;
export type AutomationWebhookConfig = z.output<typeof webhookConfigSchema>;
export type AutomationAiAgentConfig = z.output<typeof aiAgentConfigSchema>;

// --- request payloads -----------------------------------------------------

export const createAutomationSchema = z.object({
  name: z.string().trim().min(1, 'Name is required.').max(AUTOMATION_NAME_MAX_LENGTH),
  description: z.string().trim().max(500).nullable().optional(),
  graph: automationGraphSchema.optional(),
});
export type CreateAutomationInput = z.input<typeof createAutomationSchema>;

export const updateAutomationSchema = z
  .object({
    name: z.string().trim().min(1).max(AUTOMATION_NAME_MAX_LENGTH).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    graph: automationGraphSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });
export type UpdateAutomationInput = z.input<typeof updateAutomationSchema>;

export const listAutomationRunsQuerySchema = z.object({
  status: z.enum(AUTOMATION_RUN_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListAutomationRunsQuery = z.output<typeof listAutomationRunsQuerySchema>;

// --- API view models ------------------------------------------------------

export interface AutomationRunCounts {
  total: number;
  running: number;
  waiting: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export interface AutomationTriggerSummary {
  operator: AutomationTriggerOperator;
  value: string | null;
}

export interface AutomationSummary {
  id: string;
  name: string;
  description: string | null;
  status: AutomationStatus;
  /** Null until the automation has been published at least once. */
  publishedVersion: number | null;
  /** The trigger of the published version, or of the draft when never published. */
  trigger: AutomationTriggerSummary | null;
  runs: AutomationRunCounts;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationDetail extends AutomationSummary {
  /** The editable draft graph — what the builder loads. */
  graph: AutomationGraph;
  /** The immutable published graph, when there is one. */
  publishedGraph: AutomationGraph | null;
  publishedAt: string | null;
  /** True when the draft differs from the published version. */
  hasUnpublishedChanges: boolean;
}

export interface AutomationStepRunView {
  id: string;
  nodeId: string;
  nodeType: AutomationNodeType;
  status: AutomationStepStatus;
  attempt: number;
  /** Which output a condition took; null for every other node type. */
  branch: AutomationBranch | null;
  /** Safe, non-secret detail: a message id, an HTTP status, a resume time. */
  output: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface AutomationRunSummary {
  id: string;
  automationId: string;
  automationVersion: number;
  status: AutomationRunStatus;
  contact: { id: string; waId: string; displayName: string | null } | null;
  conversationId: string | null;
  triggerMessageId: string | null;
  triggerText: string | null;
  currentNodeId: string | null;
  stepsExecuted: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  completedAt: string | null;
  /** Milliseconds from startedAt to completedAt, or to now while unfinished. */
  durationMs: number;
}

export interface AutomationRunDetail extends AutomationRunSummary {
  steps: AutomationStepRunView[];
  /** The exact graph this run executes — the published version, not the draft. */
  graph: AutomationGraph;
}

export interface AutomationListResult {
  automations: AutomationSummary[];
  total: number;
  page: number;
  pageSize: number;
  /** Plan limit view, so the frontend never hardcodes plan numbers. */
  limit: AutomationLimitView;
}

export interface AutomationLimitView {
  limit: number;
  used: number;
  remaining: number;
}

export interface AutomationRunListResult {
  runs: AutomationRunSummary[];
  total: number;
  page: number;
  pageSize: number;
}

/** Stable machine-readable code on an over-limit activation (HTTP 403). */
export const AUTOMATION_LIMIT_REACHED = 'automation_limit_reached';
/** Stable code for a publish rejected by graph validation (HTTP 422). */
export const AUTOMATION_GRAPH_INVALID = 'automation_graph_invalid';

// --- matching -------------------------------------------------------------

function normalize(value: string, caseSensitive: boolean): string {
  return caseSensitive ? value.trim() : value.trim().toLowerCase();
}

/**
 * The one place inbound text is matched, for both triggers and conditions —
 * so "contains" can never mean two different things in two places.
 *
 * A message with no text (an image, or Meta's `unsupported` type) matches
 * only `any`.
 */
export function matchesText(
  text: string | null | undefined,
  operator: AutomationTriggerOperator | AutomationConditionOperator,
  value: string | null | undefined,
  caseSensitive = false,
): boolean {
  if (operator === 'any') return true;
  const needle = normalize(value ?? '', caseSensitive);
  // An unconfigured operator never matches; publish validation rejects it.
  if (needle.length === 0) return false;
  const haystack = normalize(text ?? '', caseSensitive);
  switch (operator) {
    case 'equals':
      return haystack === needle;
    case 'contains':
      return haystack.includes(needle);
    case 'starts_with':
      return haystack.startsWith(needle);
    case 'not_contains':
      return !haystack.includes(needle);
    default:
      return false;
  }
}

// --- graph validation -----------------------------------------------------

export interface AutomationGraphIssue {
  /** Stable, machine-readable. The UI maps it to a node highlight. */
  code: string;
  message: string;
  nodeId?: string;
}

export interface AutomationGraphValidationContext {
  /** Whether this workspace has an AI agent that could run an AI Agent step. */
  aiAgentAvailable?: boolean;
  /**
   * Templates in this workspace, by id, with their current status. Omitted
   * when validating in the browser, where only structural rules apply.
   */
  templates?: ReadonlyMap<string, { status: string; name: string; bodyParameterCount: number }>;
  /** Whether a webhook URL is acceptable. Defaults to a structural http(s) check. */
  isWebhookUrlAllowed?: (url: string) => boolean;
}

function defaultWebhookUrlAllowed(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isExecutableNodeType(type: AutomationNodeType): boolean {
  return type !== AUTOMATION_TRIGGER_NODE_TYPE;
}

/** Human-readable step names. Validation messages name the step, never its generated id. */
export const AUTOMATION_NODE_LABELS: Record<AutomationNodeType, string> = {
  TRIGGER_MESSAGE_RECEIVED: 'Incoming Message',
  CONDITION_MESSAGE_TEXT: 'Message Condition',
  ACTION_SEND_TEXT: 'Send Text',
  ACTION_SEND_TEMPLATE: 'Send Template',
  ACTION_DELAY: 'Delay',
  ACTION_WEBHOOK: 'Webhook',
  ACTION_AI_AGENT: 'AI Agent',
};

function labelOf(node: AutomationNode | undefined, fallbackId: string): string {
  return node ? AUTOMATION_NODE_LABELS[node.type] : fallbackId;
}

/**
 * Every rule a graph must satisfy before it can be published. Pure: no
 * database, no network — the API supplies template state through `context`.
 *
 * Returns every issue found, not just the first, so the builder can show
 * them all at once.
 */
export function validateAutomationGraph(
  graph: AutomationGraph,
  context: AutomationGraphValidationContext = {},
): AutomationGraphIssue[] {
  const issues: AutomationGraphIssue[] = [];
  const { nodes, edges } = graph;

  if (nodes.length > AUTOMATION_MAX_NODES) {
    issues.push({
      code: 'too_many_nodes',
      message: `An automation may contain at most ${AUTOMATION_MAX_NODES} nodes; this one has ${nodes.length}.`,
    });
  }

  const byId = new Map<string, AutomationNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      issues.push({ code: 'duplicate_node_id', message: `Two nodes share the id "${node.id}".`, nodeId: node.id });
      continue;
    }
    byId.set(node.id, node);
  }

  const triggers = nodes.filter((node) => node.type === AUTOMATION_TRIGGER_NODE_TYPE);
  if (triggers.length === 0) {
    issues.push({ code: 'missing_trigger', message: 'Add a trigger — an automation needs exactly one.' });
  } else if (triggers.length > 1) {
    issues.push({
      code: 'multiple_triggers',
      message: `An automation must have exactly one trigger; this one has ${triggers.length}.`,
    });
  }

  for (const edge of edges) {
    if (!byId.has(edge.source)) {
      issues.push({ code: 'edge_source_missing', message: `A connection starts at unknown node "${edge.source}".` });
    }
    if (!byId.has(edge.target)) {
      issues.push({ code: 'edge_target_missing', message: `A connection ends at unknown node "${edge.target}".` });
    }
    if (edge.source === edge.target) {
      issues.push({ code: 'self_loop', message: 'A node cannot be connected to itself.', nodeId: edge.source });
    }
    const source = byId.get(edge.source);
    if (source && source.type !== 'CONDITION_MESSAGE_TEXT' && edge.branch) {
      issues.push({
        code: 'branch_on_non_condition',
        message: `Only a Message Condition has YES/NO outputs, but the ${labelOf(source, edge.source)} step has a branch connection.`,
        nodeId: edge.source,
      });
    }
    if (source?.type === 'CONDITION_MESSAGE_TEXT' && !edge.branch) {
      issues.push({
        code: 'condition_branch_missing',
        message: 'Each connection out of a Message Condition must be labelled YES or NO.',
        nodeId: edge.source,
      });
    }
  }

  // Per-node outgoing-edge rules.
  for (const node of byId.values()) {
    const outgoing = edges.filter((edge) => edge.source === node.id);
    if (node.type === 'CONDITION_MESSAGE_TEXT') {
      for (const branch of AUTOMATION_BRANCHES) {
        if (outgoing.filter((edge) => edge.branch === branch).length > 1) {
          issues.push({
            code: 'duplicate_branch',
            message: `This Message Condition has more than one ${branch} connection.`,
            nodeId: node.id,
          });
        }
      }
      if (outgoing.length === 0) {
        issues.push({
          code: 'condition_not_connected',
          message: 'This Message Condition needs at least one YES or NO connection.',
          nodeId: node.id,
        });
      }
    } else if (outgoing.length > 1) {
      issues.push({
        code: 'multiple_outputs',
        message: `The ${AUTOMATION_NODE_LABELS[node.type]} step has ${outgoing.length} outgoing connections; only a condition may branch.`,
        nodeId: node.id,
      });
    }
  }

  // Reachability from the trigger, and cycle detection over the same walk.
  const trigger = triggers[0];
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    adjacency.set(edge.source, [...(adjacency.get(edge.source) ?? []), edge.target]);
  }

  const reachable = new Set<string>();
  if (trigger) {
    const stack = [trigger.id];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (reachable.has(current)) continue;
      reachable.add(current);
      for (const next of adjacency.get(current) ?? []) stack.push(next);
    }
    for (const node of byId.values()) {
      if (isExecutableNodeType(node.type) && !reachable.has(node.id)) {
        issues.push({
          code: 'node_not_connected',
          message: `The ${AUTOMATION_NODE_LABELS[node.type]} step is not connected to the trigger, so it would never run.`,
          nodeId: node.id,
        });
      }
    }
  }

  // Cycles: a back edge in a depth-first walk. Cycles are unsupported
  // outright (the engine executes each node at most once per run), so any
  // cycle is rejected rather than bounded.
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Map<string, number>();
  for (const id of byId.keys()) colour.set(id, WHITE);
  const visit = (id: string): void => {
    colour.set(id, GREY);
    for (const next of adjacency.get(id) ?? []) {
      const state = colour.get(next);
      if (state === GREY) {
        issues.push({
          code: 'cycle_detected',
          message: `${labelOf(byId.get(id), id)} loops back to ${labelOf(byId.get(next), next)}. Loops are not supported.`,
          nodeId: id,
        });
        continue;
      }
      if (state === WHITE) visit(next);
    }
    colour.set(id, BLACK);
  };
  for (const id of byId.keys()) {
    if (colour.get(id) === WHITE) visit(id);
  }

  // Per-node configuration.
  const urlAllowed = context.isWebhookUrlAllowed ?? defaultWebhookUrlAllowed;
  for (const node of byId.values()) {
    switch (node.type) {
      case 'TRIGGER_MESSAGE_RECEIVED': {
        if (node.config.operator !== 'any' && !node.config.value?.trim()) {
          issues.push({
            code: 'trigger_not_configured',
            message: 'Enter the text the trigger should match.',
            nodeId: node.id,
          });
        }
        break;
      }
      case 'CONDITION_MESSAGE_TEXT': {
        if (!node.config.value?.trim()) {
          issues.push({
            code: 'condition_not_configured',
            message: 'This Message Condition needs text to compare against.',
            nodeId: node.id,
          });
        }
        break;
      }
      case 'ACTION_SEND_TEXT': {
        if (!node.config.text.trim()) {
          issues.push({ code: 'text_empty', message: 'A Send Text step needs a message.', nodeId: node.id });
        }
        break;
      }
      case 'ACTION_SEND_TEMPLATE': {
        const templateId = node.config.templateId;
        if (!templateId) {
          issues.push({ code: 'template_missing', message: 'Choose a template to send.', nodeId: node.id });
          break;
        }
        const templates = context.templates;
        if (!templates) break;
        const template = templates.get(templateId);
        if (!template) {
          issues.push({
            code: 'template_not_found',
            message: 'The selected template no longer exists in this workspace.',
            nodeId: node.id,
          });
          break;
        }
        if (template.status !== 'APPROVED') {
          issues.push({
            code: 'template_not_approved',
            message: `Template "${template.name}" is ${template.status}; only APPROVED templates can be sent.`,
            nodeId: node.id,
          });
        }
        if (node.config.bodyParameters.length !== template.bodyParameterCount) {
          issues.push({
            code: 'template_parameter_mismatch',
            message: `Template "${template.name}" needs ${template.bodyParameterCount} parameter(s); ${node.config.bodyParameters.length} provided.`,
            nodeId: node.id,
          });
        }
        break;
      }
      case 'ACTION_DELAY': {
        if (!Number.isInteger(node.config.amount) || node.config.amount <= 0) {
          issues.push({ code: 'delay_not_positive', message: 'A delay must be greater than zero.', nodeId: node.id });
          break;
        }
        const minutes = delayToMinutes(node.config.amount, node.config.unit);
        if (minutes > AUTOMATION_MAX_DELAY_MINUTES) {
          issues.push({
            code: 'delay_too_long',
            message: `A delay may be at most ${AUTOMATION_MAX_DELAY_MINUTES / (24 * 60)} days.`,
            nodeId: node.id,
          });
        }
        break;
      }
      case 'ACTION_AI_AGENT': {
        // Only checked when the API supplies the context; the builder in the
        // browser cannot know, and publish is where it matters.
        if (context.aiAgentAvailable === false) {
          issues.push({
            code: 'ai_agent_unavailable',
            message: 'Set up and activate the AI Agent before publishing a flow that uses it.',
            nodeId: node.id,
          });
        }
        break;
      }
      case 'ACTION_WEBHOOK': {
        if (!node.config.url.trim()) {
          issues.push({ code: 'webhook_url_missing', message: 'A webhook step needs a URL.', nodeId: node.id });
          break;
        }
        if (!urlAllowed(node.config.url)) {
          issues.push({
            code: 'webhook_url_invalid',
            message: 'Enter a valid http(s) URL that is not a private or internal address.',
            nodeId: node.id,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  return issues;
}

/** The next node id to execute after `nodeId`, or null when the run ends there. */
export function nextNodeId(graph: AutomationGraph, nodeId: string, branch: AutomationBranch | null = null): string | null {
  const outgoing = graph.edges.filter((edge) => edge.source === nodeId);
  const match = branch ? outgoing.find((edge) => edge.branch === branch) : outgoing[0];
  return match?.target ?? null;
}

export function findNode(graph: AutomationGraph, nodeId: string): AutomationNode | null {
  return graph.nodes.find((node) => node.id === nodeId) ?? null;
}

export function findTriggerNode(graph: AutomationGraph): AutomationNode | null {
  return graph.nodes.find((node) => node.type === AUTOMATION_TRIGGER_NODE_TYPE) ?? null;
}

/** An empty starting graph: one trigger, nothing else. */
export function emptyAutomationGraph(): AutomationGraph {
  return {
    version: AUTOMATION_GRAPH_VERSION,
    nodes: [
      {
        id: 'trigger',
        type: 'TRIGGER_MESSAGE_RECEIVED',
        position: { x: 80, y: 80 },
        config: { operator: 'contains', value: '', caseSensitive: false },
      },
    ],
    edges: [],
  };
}
