import type { LoggerService, LogLevel } from '@nestjs/common';
import { getRequestContext } from './request-context';

/**
 * Ordered most- to least-severe. LOG_LEVEL names the least severe level that
 * is still emitted.
 */
const LEVEL_ORDER: readonly LogLevel[] = ['error', 'warn', 'log', 'debug', 'verbose'];

export type LogLevelName = (typeof LEVEL_ORDER)[number];

export function isLogLevelName(value: string): value is LogLevelName {
  return (LEVEL_ORDER as readonly string[]).includes(value);
}

/**
 * Keys whose values must never reach a log line, matched case-insensitively
 * as substrings. This is a backstop, not the primary control: the primary
 * control is that callers do not pass secrets in the first place. Belt and
 * braces, because a single leaked token in a log aggregator is a credential
 * disclosure.
 */
const REDACT_KEY_PATTERN =
  /(password|passwd|secret|token|authorization|cookie|apikey|api_key|encryption_key|credential|signature|pin)/i;

const REDACTED = '[redacted]';

/**
 * Recursively replaces sensitive-looking values. Depth-limited so a
 * pathological object cannot turn logging into a CPU sink.
 */
function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => redact(entry, depth + 1));
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      output[key] = REDACT_KEY_PATTERN.test(key) ? REDACTED : redact(entry, depth + 1);
    }
    return output;
  }
  return '[unserialisable]';
}

export interface JsonLoggerOptions {
  service: string;
  level: LogLevelName;
  /** Set false for human-readable output in local development. */
  json?: boolean;
}

/**
 * Structured logger for the API (audit B-03).
 *
 * Before this the API used Nest's default string logger with no request
 * logging at all — there was no record of which user hit which endpoint with
 * what result, and no way to trace a request across web BFF -> API -> worker.
 *
 * Deliberately dependency-free: the API serves JSON and needs one line per
 * event with a fixed shape, which is a few dozen lines of code. Pulling in a
 * logging framework would add a dependency and a transitive tree to audit for
 * no capability this actually uses.
 */
export class JsonLogger implements LoggerService {
  private readonly threshold: number;

  public constructor(private readonly options: JsonLoggerOptions) {
    this.threshold = LEVEL_ORDER.indexOf(options.level);
  }

  public log(message: unknown, ...rest: unknown[]): void {
    this.emit('log', message, rest);
  }
  public error(message: unknown, ...rest: unknown[]): void {
    this.emit('error', message, rest);
  }
  public warn(message: unknown, ...rest: unknown[]): void {
    this.emit('warn', message, rest);
  }
  public debug(message: unknown, ...rest: unknown[]): void {
    this.emit('debug', message, rest);
  }
  public verbose(message: unknown, ...rest: unknown[]): void {
    this.emit('verbose', message, rest);
  }

  /** Structured event with explicit fields — preferred over free-text messages. */
  public event(level: LogLevelName, event: string, fields: Record<string, unknown> = {}): void {
    if (!this.enabled(level)) return;
    this.write({ level, event, ...(redact(fields) as Record<string, unknown>) });
  }

  private enabled(level: LogLevelName): boolean {
    return LEVEL_ORDER.indexOf(level) <= this.threshold;
  }

  private emit(level: LogLevelName, message: unknown, rest: unknown[]): void {
    if (!this.enabled(level)) return;

    // Nest passes the emitting class name as the last vararg.
    const context = typeof rest[rest.length - 1] === 'string' ? (rest.pop() as string) : undefined;
    const record: Record<string, unknown> = {
      level,
      event: 'app.message',
      message: typeof message === 'string' ? message : (redact(message) as unknown),
    };
    if (context) record.context = context;
    if (rest.length > 0) record.detail = redact(rest);
    this.write(record);
  }

  private write(record: Record<string, unknown>): void {
    const requestContext = getRequestContext();
    const line = {
      timestamp: new Date().toISOString(),
      service: this.options.service,
      ...record,
      ...(requestContext
        ? {
            requestId: requestContext.requestId,
            userId: requestContext.userId,
            organizationId: requestContext.organizationId,
            companyId: requestContext.companyId,
          }
        : {}),
    };

    const level = String(record.level);
    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    if (this.options.json === false) {
      stream.write(`${line.timestamp} ${level.toUpperCase()} ${String(record.event)} ${JSON.stringify(record)}\n`);
      return;
    }
    stream.write(`${JSON.stringify(line)}\n`);
  }
}
