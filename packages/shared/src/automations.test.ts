import { describe, expect, it } from 'vitest';
import {
  AUTOMATION_MAX_DELAY_MINUTES,
  delayToMinutes,
  emptyAutomationGraph,
  matchesText,
  nextNodeId,
  validateAutomationGraph,
  type AutomationGraph,
} from './automations';

function trigger(value = 'price') {
  return {
    id: 'trigger',
    type: 'TRIGGER_MESSAGE_RECEIVED' as const,
    position: { x: 0, y: 0 },
    config: { operator: 'contains' as const, value, caseSensitive: false },
  };
}

function sendText(id: string, text = 'hello') {
  return { id, type: 'ACTION_SEND_TEXT' as const, position: { x: 0, y: 0 }, config: { text } };
}

function graph(nodes: AutomationGraph['nodes'], edges: AutomationGraph['edges']): AutomationGraph {
  return { version: 1, nodes, edges };
}

function codes(result: ReturnType<typeof validateAutomationGraph>): string[] {
  return result.map((issue) => issue.code);
}

describe('matchesText', () => {
  it('ignores case and surrounding whitespace by default', () => {
    expect(matchesText('  What is the PRICE? ', 'contains', 'price')).toBe(true);
    expect(matchesText('What is the PRICE?', 'equals', 'price')).toBe(false);
    expect(matchesText('Price', 'equals', 'price')).toBe(true);
    expect(matchesText('price list', 'starts_with', 'price')).toBe(true);
    expect(matchesText('the price list', 'starts_with', 'price')).toBe(false);
  });

  it('honours case sensitivity when asked', () => {
    expect(matchesText('PRICE', 'equals', 'price', true)).toBe(false);
    expect(matchesText('price', 'equals', 'price', true)).toBe(true);
  });

  it('treats not_contains as the negation of contains', () => {
    expect(matchesText('just browsing', 'not_contains', 'price')).toBe(true);
    expect(matchesText('what price', 'not_contains', 'price')).toBe(false);
  });

  it('matches `any` even for a message with no text, and matches nothing else', () => {
    // An image, or Meta's `unsupported` type, arrives with a null body.
    expect(matchesText(null, 'any', undefined)).toBe(true);
    expect(matchesText(null, 'contains', 'price')).toBe(false);
  });

  it('never matches an operator with no configured value', () => {
    expect(matchesText('anything at all', 'contains', '')).toBe(false);
    expect(matchesText('anything at all', 'contains', undefined)).toBe(false);
  });
});

describe('validateAutomationGraph', () => {
  it('accepts a trigger wired to one action', () => {
    expect(validateAutomationGraph(graph([trigger(), sendText('reply')], [{ id: 'e1', source: 'trigger', target: 'reply', branch: null }]))).toEqual([]);
  });

  it('requires exactly one trigger', () => {
    expect(codes(validateAutomationGraph(graph([sendText('reply')], [])))).toContain('missing_trigger');
    const two = graph([trigger(), { ...trigger(), id: 'trigger2' }, sendText('reply')], [
      { id: 'e1', source: 'trigger', target: 'reply', branch: null },
    ]);
    expect(codes(validateAutomationGraph(two))).toContain('multiple_triggers');
  });

  it('rejects an unreachable executable node and a cycle', () => {
    const orphan = graph([trigger(), sendText('reply'), sendText('orphan')], [
      { id: 'e1', source: 'trigger', target: 'reply', branch: null },
    ]);
    expect(codes(validateAutomationGraph(orphan))).toContain('node_not_connected');

    const loop = graph([trigger(), sendText('a'), sendText('b')], [
      { id: 'e1', source: 'trigger', target: 'a', branch: null },
      { id: 'e2', source: 'a', target: 'b', branch: null },
      { id: 'e3', source: 'b', target: 'a', branch: null },
    ]);
    expect(codes(validateAutomationGraph(loop))).toContain('cycle_detected');
  });

  it('rejects a self-loop and a duplicate branch', () => {
    const selfLoop = graph([trigger(), sendText('a')], [
      { id: 'e1', source: 'trigger', target: 'a', branch: null },
      { id: 'e2', source: 'a', target: 'a', branch: null },
    ]);
    expect(codes(validateAutomationGraph(selfLoop))).toContain('self_loop');

    const condition = {
      id: 'cond',
      type: 'CONDITION_MESSAGE_TEXT' as const,
      position: { x: 0, y: 0 },
      config: { operator: 'contains' as const, value: 'urgent', caseSensitive: false },
    };
    const duplicate = graph([trigger(), condition, sendText('a'), sendText('b')], [
      { id: 'e1', source: 'trigger', target: 'cond', branch: null },
      { id: 'e2', source: 'cond', target: 'a', branch: 'YES' },
      { id: 'e3', source: 'cond', target: 'b', branch: 'YES' },
    ]);
    expect(codes(validateAutomationGraph(duplicate))).toContain('duplicate_branch');
  });

  it('checks a template exists, is approved, and has the right parameter count', () => {
    const node = {
      id: 'tpl',
      type: 'ACTION_SEND_TEMPLATE' as const,
      position: { x: 0, y: 0 },
      config: { templateId: 't1', bodyParameters: [], headerParameter: null },
    };
    const withTemplate = graph([trigger(), node], [{ id: 'e1', source: 'trigger', target: 'tpl', branch: null }]);

    expect(codes(validateAutomationGraph(withTemplate, { templates: new Map() }))).toContain('template_not_found');
    expect(
      codes(
        validateAutomationGraph(withTemplate, {
          templates: new Map([['t1', { status: 'PENDING', name: 'welcome', bodyParameterCount: 0 }]]),
        }),
      ),
    ).toContain('template_not_approved');
    expect(
      codes(
        validateAutomationGraph(withTemplate, {
          templates: new Map([['t1', { status: 'APPROVED', name: 'welcome', bodyParameterCount: 2 }]]),
        }),
      ),
    ).toContain('template_parameter_mismatch');
    expect(
      validateAutomationGraph(withTemplate, {
        templates: new Map([['t1', { status: 'APPROVED', name: 'welcome', bodyParameterCount: 0 }]]),
      }),
    ).toEqual([]);
  });

  it('bounds delays and rejects an unusable webhook URL', () => {
    const tooLong = {
      id: 'wait',
      type: 'ACTION_DELAY' as const,
      position: { x: 0, y: 0 },
      config: { amount: AUTOMATION_MAX_DELAY_MINUTES + 1, unit: 'minutes' as const },
    };
    expect(
      codes(validateAutomationGraph(graph([trigger(), tooLong], [{ id: 'e1', source: 'trigger', target: 'wait', branch: null }]))),
    ).toContain('delay_too_long');

    const hook = {
      id: 'hook',
      type: 'ACTION_WEBHOOK' as const,
      position: { x: 0, y: 0 },
      config: { url: 'ftp://example.com/x', body: {} },
    };
    expect(
      codes(validateAutomationGraph(graph([trigger(), hook], [{ id: 'e1', source: 'trigger', target: 'hook', branch: null }]))),
    ).toContain('webhook_url_invalid');
  });

  it('flags an empty starting graph as having nothing wired up yet', () => {
    // One trigger, no value, no steps — exactly what the builder opens with.
    expect(codes(validateAutomationGraph(emptyAutomationGraph()))).toContain('trigger_not_configured');
  });
});

describe('nextNodeId', () => {
  it('follows the only edge, or the matching branch', () => {
    const condition = {
      id: 'cond',
      type: 'CONDITION_MESSAGE_TEXT' as const,
      position: { x: 0, y: 0 },
      config: { operator: 'contains' as const, value: 'urgent', caseSensitive: false },
    };
    const source = graph([trigger(), condition, sendText('yes'), sendText('no')], [
      { id: 'e1', source: 'trigger', target: 'cond', branch: null },
      { id: 'e2', source: 'cond', target: 'yes', branch: 'YES' },
      { id: 'e3', source: 'cond', target: 'no', branch: 'NO' },
    ]);
    expect(nextNodeId(source, 'trigger')).toBe('cond');
    expect(nextNodeId(source, 'cond', 'YES')).toBe('yes');
    expect(nextNodeId(source, 'cond', 'NO')).toBe('no');
    expect(nextNodeId(source, 'yes')).toBeNull();
  });
});

describe('delayToMinutes', () => {
  it('converts every supported unit', () => {
    expect(delayToMinutes(10, 'minutes')).toBe(10);
    expect(delayToMinutes(2, 'hours')).toBe(120);
    expect(delayToMinutes(1, 'days')).toBe(1440);
  });
});
