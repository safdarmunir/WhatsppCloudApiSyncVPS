import type { Prisma } from '@cloudvision/database';
import {
  automationGraphSchema,
  emptyAutomationGraph,
  type AutomationGraph,
  type AutomationNodeType,
} from '@cloudvision/shared';

/**
 * Parses a graph out of a Json column.
 *
 * Stored graphs were validated on the way in, but a row could predate a
 * schema change (or be hand-edited), and a broken automation must never take
 * down inbound message processing — so this returns null instead of throwing
 * and every caller decides what a null graph means for it.
 */
export function parseStoredGraph(value: Prisma.JsonValue | null | undefined): AutomationGraph | null {
  if (value === null || value === undefined) return null;
  const parsed = automationGraphSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A stored draft graph, falling back to a fresh empty one for a corrupt row. */
export function parseDraftGraph(value: Prisma.JsonValue | null | undefined): AutomationGraph {
  return parseStoredGraph(value) ?? emptyAutomationGraph();
}

/** Graphs are compared by value to decide whether a draft differs from what is published. */
export function graphsEqual(a: AutomationGraph | null, b: AutomationGraph | null): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * Node and edge order, and key order inside a node, are presentation
 * details — a builder re-render must not count as an unpublished change.
 */
function canonical(graph: AutomationGraph) {
  return {
    version: graph.version,
    nodes: [...graph.nodes]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((node) => ({ id: node.id, type: node.type, config: node.config })),
    edges: [...graph.edges]
      .sort((left, right) => `${left.source}->${left.target}:${left.branch ?? ''}`.localeCompare(`${right.source}->${right.target}:${right.branch ?? ''}`))
      .map((edge) => ({ source: edge.source, target: edge.target, branch: edge.branch ?? null })),
  };
}

/** Prisma's AutomationNodeType enum values are byte-identical to the shared ones. */
export function toPrismaNodeType(type: AutomationNodeType): AutomationNodeType {
  return type;
}
