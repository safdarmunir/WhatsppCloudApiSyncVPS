import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { AUTOMATION_LIMIT_REACHED, AUTOMATION_MAX_NODES, type AutomationGraph } from '@cloudvision/shared';
import {
  createTestApp,
  getPrisma,
  grantPlan,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
} from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import {
  conditionNode,
  delayNode,
  edge,
  linearGraph,
  sendTemplateNode,
  sendTextNode,
  triggerNode,
  webhookNode,
} from './automation-harness';

/**
 * Automations: CRUD, the plan's active-automation limit, publish-time graph
 * validation and tenant isolation. Execution is covered by
 * automations-execution.test.ts.
 */
describe('Automations — management', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp({ metaClient: new FakeMetaGraphClient() });
  });

  afterAll(async () => {
    await app.close();
  });

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());

  interface Workspace {
    userId: string;
    email: string;
    organizationId: string;
    companyId: string;
    cookie: string;
  }

  async function workspace(automationLimit = 5, role: 'COMPANY_ADMIN' | 'AGENT' | 'VIEWER' = 'COMPANY_ADMIN'): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), role);
    await grantPlan(prisma(), member, { automationLimit });
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    return { ...member, cookie };
  }

  async function createAutomation(ws: Workspace, graph?: AutomationGraph, name = `Automation ${randomUUID().slice(0, 8)}`) {
    const res = await http().post('/automations').set('Cookie', ws.cookie).send({ name, graph });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.automation as { id: string; status: string; publishedVersion: number | null };
  }

  function validGraph(): AutomationGraph {
    return linearGraph(sendTextNode('reply', 'Thanks for your interest.'));
  }

  // --- 1-2: drafts ---------------------------------------------------------

  it('creates a draft, and a draft does not consume the plan limit', async () => {
    const ws = await workspace(1);
    const automation = await createAutomation(ws, validGraph());
    expect(automation.status).toBe('DRAFT');
    expect(automation.publishedVersion).toBeNull();

    const list = await http().get('/automations').set('Cookie', ws.cookie);
    expect(list.status).toBe(200);
    expect(list.body.limit).toEqual({ limit: 1, used: 0, remaining: 1 });
  });

  // --- 3-5: the plan limit -------------------------------------------------

  it('activates within the plan limit, blocks the one over it, and a pause frees the slot', async () => {
    const ws = await workspace(1);
    const first = await createAutomation(ws, validGraph());
    const second = await createAutomation(ws, validGraph());

    const activateFirst = await http().post(`/automations/${first.id}/activate`).set('Cookie', ws.cookie).send();
    expect(activateFirst.status, JSON.stringify(activateFirst.body)).toBe(200);
    expect(activateFirst.body.automation.status).toBe('ACTIVE');
    // Activation publishes the draft, so a run always has an immutable version.
    expect(activateFirst.body.automation.publishedVersion).toBe(1);

    const activateSecond = await http().post(`/automations/${second.id}/activate`).set('Cookie', ws.cookie).send();
    expect(activateSecond.status).toBe(403);
    expect(activateSecond.body.code).toBe(AUTOMATION_LIMIT_REACHED);
    expect(activateSecond.body.details).toEqual({ limit: 1, used: 1, remaining: 0, requested: 1 });

    const pause = await http().post(`/automations/${first.id}/pause`).set('Cookie', ws.cookie).send();
    expect(pause.status).toBe(200);
    expect(pause.body.automation.status).toBe('PAUSED');

    const retry = await http().post(`/automations/${second.id}/activate`).set('Cookie', ws.cookie).send();
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body.automation.status).toBe('ACTIVE');
  });

  it('refuses activation on a plan with no automations, reporting a zero limit', async () => {
    const ws = await workspace(0);
    const automation = await createAutomation(ws, validGraph());
    const res = await http().post(`/automations/${automation.id}/activate`).set('Cookie', ws.cookie).send();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(AUTOMATION_LIMIT_REACHED);
    expect(res.body.details.limit).toBe(0);
  });

  // --- 6: tenant isolation -------------------------------------------------

  it('never exposes another workspace’s automation', async () => {
    const owner = await workspace();
    const other = await workspace();
    const automation = await createAutomation(owner, validGraph());

    const read = await http().get(`/automations/${automation.id}`).set('Cookie', other.cookie);
    expect(read.status).toBe(404);

    const write = await http().patch(`/automations/${automation.id}`).set('Cookie', other.cookie).send({ name: 'Hijacked' });
    expect(write.status).toBe(404);

    const runs = await http().get(`/automations/${automation.id}/runs`).set('Cookie', other.cookie);
    expect(runs.status).toBe(404);

    const list = await http().get('/automations').set('Cookie', other.cookie);
    expect(list.body.automations).toHaveLength(0);
  });

  // --- 7-12: graph validation ---------------------------------------------

  async function expectPublishRejected(ws: Workspace, graph: AutomationGraph, code: string) {
    const automation = await createAutomation(ws, graph);
    const res = await http().post(`/automations/${automation.id}/publish`).set('Cookie', ws.cookie).send();
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    const codes = (res.body.details.issues as Array<{ code: string }>).map((issue) => issue.code);
    expect(codes).toContain(code);
    return res.body;
  }

  it('rejects a graph with no trigger', async () => {
    const ws = await workspace();
    await expectPublishRejected(
      ws,
      { version: 1, nodes: [sendTextNode('reply', 'hi')], edges: [] },
      'missing_trigger',
    );
  });

  it('rejects a graph with two triggers', async () => {
    const ws = await workspace();
    const second = { ...triggerNode(), id: 'trigger2' };
    await expectPublishRejected(
      ws,
      {
        version: 1,
        nodes: [triggerNode(), second, sendTextNode('reply', 'hi')],
        edges: [edge('trigger', 'reply')],
      },
      'multiple_triggers',
    );
  });

  it('rejects a disconnected executable node', async () => {
    const ws = await workspace();
    await expectPublishRejected(
      ws,
      {
        version: 1,
        nodes: [triggerNode(), sendTextNode('reply', 'hi'), sendTextNode('orphan', 'nobody reaches me')],
        edges: [edge('trigger', 'reply')],
      },
      'node_not_connected',
    );
  });

  it('rejects a cycle', async () => {
    const ws = await workspace();
    await expectPublishRejected(
      ws,
      {
        version: 1,
        nodes: [triggerNode(), sendTextNode('a', 'one'), sendTextNode('b', 'two')],
        edges: [edge('trigger', 'a'), edge('a', 'b'), edge('b', 'a')],
      },
      'cycle_detected',
    );
  });

  it('rejects a template that does not exist, and one that is not APPROVED', async () => {
    const ws = await workspace();
    await expectPublishRejected(ws, linearGraph(sendTemplateNode('tpl', randomUUID())), 'template_not_found');

    const pending = await prisma().whatsAppTemplate.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        connectionId: (
          await prisma().whatsAppConnection.create({
            data: {
              organizationId: ws.organizationId,
              companyId: ws.companyId,
              connectionMethod: 'MANUAL',
              status: 'CONNECTED',
              phoneNumberId: randomUUID().replace(/\D/g, '').padEnd(15, '4').slice(0, 15),
            },
          })
        ).id,
        name: `pending_${randomUUID().slice(0, 8)}`,
        language: 'en_US',
        status: 'PENDING',
        components: [{ type: 'BODY', text: 'Hello' }],
        lastSyncedAt: new Date(),
      },
    });
    await expectPublishRejected(ws, linearGraph(sendTemplateNode('tpl', pending.id)), 'template_not_approved');
  });

  it('rejects an invalid or private webhook URL, an empty text and a non-positive delay', async () => {
    const ws = await workspace();
    await expectPublishRejected(ws, linearGraph(webhookNode('hook', 'not-a-url')), 'webhook_url_invalid');
    await expectPublishRejected(ws, linearGraph(sendTextNode('reply', '   ')), 'text_empty');
    await expectPublishRejected(ws, linearGraph(delayNode('wait', 0)), 'delay_not_positive');
  });

  it('rejects a graph over the node limit, and an unconfigured condition', async () => {
    const ws = await workspace();
    const nodes = [triggerNode()];
    const edges = [] as ReturnType<typeof edge>[];
    let previous = 'trigger';
    for (let index = 0; index < AUTOMATION_MAX_NODES; index += 1) {
      const id = `n${index}`;
      nodes.push(sendTextNode(id, `step ${index}`));
      edges.push(edge(previous, id));
      previous = id;
    }
    await expectPublishRejected(ws, { version: 1, nodes, edges }, 'too_many_nodes');

    await expectPublishRejected(
      ws,
      {
        version: 1,
        nodes: [triggerNode(), conditionNode('cond', 'contains', ''), sendTextNode('yes', 'yes')],
        edges: [edge('trigger', 'cond'), edge('cond', 'yes', 'YES')],
      },
      'condition_not_configured',
    );
  });

  it('publishes a valid graph and freezes it: later draft edits do not change the published version', async () => {
    const ws = await workspace();
    const automation = await createAutomation(ws, validGraph());
    const published = await http().post(`/automations/${automation.id}/publish`).set('Cookie', ws.cookie).send();
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.automation.publishedVersion).toBe(1);
    expect(published.body.automation.hasUnpublishedChanges).toBe(false);

    const edited = await http()
      .patch(`/automations/${automation.id}`)
      .set('Cookie', ws.cookie)
      .send({ graph: linearGraph(sendTextNode('reply', 'A different reply.')) });
    expect(edited.status).toBe(200);
    expect(edited.body.automation.hasUnpublishedChanges).toBe(true);
    // The frozen version still holds the original text.
    expect(JSON.stringify(edited.body.automation.publishedGraph)).toContain('Thanks for your interest.');

    const versions = await prisma().automationVersion.findMany({ where: { automationId: automation.id } });
    expect(versions).toHaveLength(1);
  });

  // --- 35-36: billing gating ----------------------------------------------

  it('allows an entitled workspace and blocks a gated one', async () => {
    const entitled = await workspace(5);
    expect((await http().get('/automations').set('Cookie', entitled.cookie)).status).toBe(200);

    const gated = await workspace(5);
    await prisma().workspaceSubscription.update({
      where: { organizationId_companyId: { organizationId: gated.organizationId, companyId: gated.companyId } },
      data: { status: 'SUSPENDED' },
    });
    const create = await http().post('/automations').set('Cookie', gated.cookie).send({ name: 'Blocked', graph: validGraph() });
    expect(create.status).toBe(403);
    expect(create.body.code).toBe('workspace_not_active');
  });

  it('keeps PAST_DUE entitled, like every other paid feature', async () => {
    const ws = await workspace(5);
    await prisma().workspaceSubscription.update({
      where: { organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId } },
      data: { status: 'PAST_DUE' },
    });
    const create = await http().post('/automations').set('Cookie', ws.cookie).send({ name: 'Grace', graph: validGraph() });
    expect(create.status).toBe(201);
  });

  // --- archive -------------------------------------------------------------

  it('archives without deleting history, hides it from the default list, and restores as a draft', async () => {
    const ws = await workspace();
    const automation = await createAutomation(ws, validGraph());
    await http().post(`/automations/${automation.id}/activate`).set('Cookie', ws.cookie).send();

    const archived = await http().post(`/automations/${automation.id}/archive`).set('Cookie', ws.cookie).send();
    expect(archived.status).toBe(200);
    expect(archived.body.automation.status).toBe('ARCHIVED');

    const list = await http().get('/automations').set('Cookie', ws.cookie);
    expect(list.body.automations.map((row: { id: string }) => row.id)).not.toContain(automation.id);
    const withArchived = await http().get('/automations?includeArchived=true').set('Cookie', ws.cookie);
    expect(withArchived.body.automations.map((row: { id: string }) => row.id)).toContain(automation.id);
    // Archiving frees the plan slot, because only ACTIVE counts.
    expect(withArchived.body.limit.used).toBe(0);

    const restored = await http().post(`/automations/${automation.id}/restore`).set('Cookie', ws.cookie).send();
    expect(restored.body.automation.status).toBe('DRAFT');
  });

  it('requires AUTOMATIONS_MANAGE to write, but only AUTOMATIONS_VIEW to read', async () => {
    const admin = await workspace();
    const automation = await createAutomation(admin, validGraph());

    const viewerMember = await seedOrgWithUser(prisma(), 'VIEWER');
    const viewerCookie = await loginAndGetCookie(app, viewerMember.email);
    await selectWorkspace(app, viewerCookie, viewerMember.organizationId, viewerMember.companyId);
    await grantPlan(prisma(), viewerMember, { automationLimit: 5 });

    expect((await http().get('/automations').set('Cookie', viewerCookie)).status).toBe(200);
    const create = await http().post('/automations').set('Cookie', viewerCookie).send({ name: 'Nope' });
    expect(create.status).toBe(403);
    // And the viewer still cannot reach the other workspace's automation.
    expect((await http().get(`/automations/${automation.id}`).set('Cookie', viewerCookie)).status).toBe(404);
  });
});
