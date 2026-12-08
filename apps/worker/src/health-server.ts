import { createServer, type Server } from 'node:http';
import type { Queue } from 'bullmq';
import type IORedis from 'ioredis';

/**
 * Minimal health endpoint for apps/worker (audit R-03).
 *
 * The worker previously had no health surface at all: no port, no endpoint,
 * and no healthcheck in Compose. A worker that was alive but wedged — for
 * example blocked forever on a callback with no timeout — was
 * indistinguishable from a healthy one, and `restart: unless-stopped` would
 * never recycle it.
 *
 * Deliberately built on node:http rather than a framework: this serves two
 * routes and must not pull a web stack into a process whose job is to drain a
 * queue.
 *
 * Exposes NO secrets — no connection strings, no queue contents, no job
 * payloads. Only booleans, counts and timestamps.
 */

export interface WorkerHealthDeps {
  connections: Array<{ label: string; client: IORedis }>;
  queues: Array<{ label: string; queue: Queue }>;
  /** Epoch ms of the last successfully completed job, or null if none yet. */
  lastJobCompletedAt: () => number | null;
  /** Epoch ms of the last job failure, or null. */
  lastJobFailedAt: () => number | null;
  startedAt: number;
}

export interface WorkerHealthReport {
  status: 'ok' | 'degraded';
  service: 'worker';
  uptimeSeconds: number;
  redis: Record<string, 'ok' | 'error'>;
  queues: Record<string, { waiting: number; active: number; delayed: number; failed: number } | 'error'>;
  lastJobCompletedAt: string | null;
  lastJobFailedAt: string | null;
}

/**
 * BullMQ requires its Redis clients to be created with
 * `maxRetriesPerRequest: null`, which means a command issued while Redis is
 * unreachable queues *forever* rather than rejecting. A health check must
 * never inherit that: without a bound, /health/ready hangs instead of
 * answering, and an orchestrator sees a timeout rather than a definite
 * "unhealthy". Every probe below is therefore raced against a short deadline.
 */
const PROBE_TIMEOUT_MS = 2_000;

function withTimeout<T>(operation: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    operation,
    new Promise<T>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`${label} probe timed out`)), PROBE_TIMEOUT_MS).unref(),
    ),
  ]);
}

async function buildReport(deps: WorkerHealthDeps): Promise<WorkerHealthReport> {
  const redis: Record<string, 'ok' | 'error'> = {};
  for (const { label, client } of deps.connections) {
    try {
      const pong = await withTimeout(client.ping(), `redis:${label}`);
      redis[label] = pong === 'PONG' ? 'ok' : 'error';
    } catch {
      redis[label] = 'error';
    }
  }

  const queues: WorkerHealthReport['queues'] = {};
  for (const { label, queue } of deps.queues) {
    try {
      // Proves the worker can actually talk to the queue, not merely that a
      // socket is open — a readiness signal, not just liveness.
      const counts = await withTimeout(
        queue.getJobCounts('waiting', 'active', 'delayed', 'failed'),
        `queue:${label}`,
      );
      queues[label] = {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        failed: counts.failed ?? 0,
      };
    } catch {
      queues[label] = 'error';
    }
  }

  const redisHealthy = Object.values(redis).every((value) => value === 'ok');
  const queuesHealthy = Object.values(queues).every((value) => value !== 'error');
  const completedAt = deps.lastJobCompletedAt();
  const failedAt = deps.lastJobFailedAt();

  return {
    status: redisHealthy && queuesHealthy ? 'ok' : 'degraded',
    service: 'worker',
    uptimeSeconds: Math.floor((Date.now() - deps.startedAt) / 1000),
    redis,
    queues,
    lastJobCompletedAt: completedAt ? new Date(completedAt).toISOString() : null,
    lastJobFailedAt: failedAt ? new Date(failedAt).toISOString() : null,
  };
}

/**
 * `/health/live`  — the process is up and the event loop is responsive.
 *                   Never touches Redis, so a Redis outage does not cause a
 *                   restart loop of an otherwise-fine worker.
 * `/health/ready` — Redis reachable AND every queue answerable. 503 when not,
 *                   which is what Compose's healthcheck acts on.
 */
export function startHealthServer(port: number, deps: WorkerHealthDeps): Server {
  const server = createServer((req, res) => {
    const url = req.url ?? '/';

    const send = (statusCode: number, body: unknown): void => {
      const payload = JSON.stringify(body);
      res.writeHead(statusCode, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(payload);
    };

    if (url.startsWith('/health/live')) {
      send(200, { status: 'ok', service: 'worker' });
      return;
    }

    if (url.startsWith('/health/ready')) {
      buildReport(deps)
        .then((report) => send(report.status === 'ok' ? 200 : 503, report))
        .catch(() => send(503, { status: 'degraded', service: 'worker' }));
      return;
    }

    send(404, { error: 'not_found' });
  });

  // Bound to all interfaces so Compose's healthcheck (which runs inside the
  // container) can reach it. The port is never published to the host in
  // docker-compose.production.yml, so it stays on the internal network.
  server.listen(port, '0.0.0.0');
  server.on('error', (error: Error) => {
    console.error('[worker] health server error:', error.message);
  });
  return server;
}
