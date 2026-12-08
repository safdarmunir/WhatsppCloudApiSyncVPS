/**
 * Structured logging for apps/worker.
 *
 * Same one-JSON-object-per-line shape the API emits, so both services land in
 * one log stream that can be filtered by `service`, `event` or `jobId`.
 * Deliberately standalone (no Nest, no dependency) — the worker is a plain
 * Node process.
 *
 * Never logs: the internal worker secret, Redis URLs, job payload contents
 * beyond identifiers, or anything from a Meta response.
 */
export type WorkerLogLevel = 'error' | 'warn' | 'log';

const LEVEL_ORDER: readonly WorkerLogLevel[] = ['error', 'warn', 'log'];

export interface WorkerLogFields {
  /** Correlates every line about one job. */
  jobId?: string;
  jobName?: string;
  queue?: string;
  campaignId?: string;
  attemptsMade?: number;
  maxAttempts?: number;
  durationMs?: number;
  error?: string;
  [key: string]: unknown;
}

export class WorkerLogger {
  private readonly threshold: number;

  public constructor(
    private readonly level: WorkerLogLevel = 'log',
    private readonly json = true,
  ) {
    this.threshold = LEVEL_ORDER.indexOf(level);
  }

  public event(level: WorkerLogLevel, event: string, fields: WorkerLogFields = {}): void {
    if (LEVEL_ORDER.indexOf(level) > this.threshold) return;

    const line = {
      timestamp: new Date().toISOString(),
      service: 'worker',
      level,
      event,
      ...fields,
    };

    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    stream.write(this.json ? `${JSON.stringify(line)}\n` : `${line.timestamp} ${level.toUpperCase()} ${event} ${JSON.stringify(fields)}\n`);
  }
}
