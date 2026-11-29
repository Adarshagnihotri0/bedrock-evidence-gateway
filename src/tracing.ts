/**
 * Execution traces (DR-002): one row per proxied model request, with where the time went.
 *
 * Stages a request can record:
 *   memory_recall  recalling project memory and adding it to the prompt (`prompt_build_ms`)
 *   upstream       the Bedrock Mantle call, including the whole stream (`adapter_ms`)
 * `routing_ms` is the time from arrival to the handler starting; `total_ms` is wall-clock time
 * until the response finished or the client went away.
 *
 * Traces hold timings and status only, never prompt or response text. Saving is fire-and-forget:
 * a database problem is logged and never affects the request.
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import { logger } from './utils/logger';

export type TraceRoute = 'anthropic' | 'openai' | 'legacy' | 'responses';
export type TraceStatus = 'success' | 'error' | 'aborted';

export interface ExecutionTraceRow {
  trace_id: string;
  route: TraceRoute;
  routing_ms: number | null;
  prompt_build_ms: number | null;
  adapter_ms: number | null;
  total_ms: number;
  status: TraceStatus;
  error_message: string | null;
  project_root: string | null;
}

/** Where finished traces go. */
export type TraceSink = (row: ExecutionTraceRow) => void;

const STAGE_COLUMNS = { memory_recall: 'prompt_build_ms', upstream: 'adapter_ms' } as const;
export type Stage = keyof typeof STAGE_COLUMNS;

export class Trace {
  readonly id = randomUUID();
  private readonly startedAt = performance.now();
  private routingMs: number | null = null;
  private readonly stages = new Map<Stage, number>();
  private error: string | null = null;

  constructor(readonly route: TraceRoute) {}

  /** Mark the moment the route handler starts. */
  routed(): void {
    this.routingMs ??= Math.round(performance.now() - this.startedAt);
  }

  /** Time `work` as `stage`. The time is recorded even when `work` throws. */
  async time<T>(stage: Stage, work: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await work();
    } finally {
      this.stages.set(stage, (this.stages.get(stage) ?? 0) + Math.round(performance.now() - start));
    }
  }

  fail(message: string): void {
    this.error ??= message.slice(0, 500);
  }

  toRow(statusCode: number, finished: boolean): ExecutionTraceRow {
    const status: TraceStatus = !finished ? 'aborted' : statusCode >= 400 || this.error ? 'error' : 'success';
    return {
      trace_id: this.id,
      route: this.route,
      routing_ms: this.routingMs,
      prompt_build_ms: this.stages.get('memory_recall') ?? null,
      adapter_ms: this.stages.get('upstream') ?? null,
      total_ms: Math.round(performance.now() - this.startedAt),
      status,
      error_message: this.error ?? (statusCode >= 400 ? `HTTP ${statusCode}` : null),
      project_root: null,
    };
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      trace?: Trace;
    }
  }
}

const ROUTES: [prefix: string, route: TraceRoute][] = [
  ['/v1/messages', 'anthropic'],
  ['/v1/chat/completions', 'openai'],
  ['/v1/completions', 'legacy'],
  ['/v1/responses', 'responses'],
];

export function routeOf(path: string): TraceRoute | null {
  return ROUTES.find(([prefix]) => path.startsWith(prefix))?.[1] ?? null;
}

/** Express middleware: give each model request a Trace and hand it to `sink` when it ends. */
export function traceMiddleware(sink: TraceSink) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const route = req.method === 'POST' ? routeOf(req.path) : null;
    if (!route) return next();
    const trace = new Trace(route);
    req.trace = trace;
    res.setHeader('x-trace-id', trace.id);
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      sink(trace.toRow(res.statusCode, res.writableFinished));
    };
    res.on('finish', finish);
    res.on('close', finish);
    next();
  };
}

/** A sink that INSERTs into `execution_traces` (migrations/003). Never throws. */
export function postgresTraceSink(pool: Pick<Pool, 'query'>): TraceSink {
  return (row) => {
    pool
      .query(
        `INSERT INTO execution_traces
           (trace_id, route, routing_ms, prompt_build_ms, adapter_ms, total_ms, status, error_message, project_root)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (trace_id) DO NOTHING`,
        [
          row.trace_id,
          row.route,
          row.routing_ms,
          row.prompt_build_ms,
          row.adapter_ms,
          row.total_ms,
          row.status,
          row.error_message,
          row.project_root,
        ],
      )
      .catch((error: unknown) => logger.warn('could not save execution trace', { trace_id: row.trace_id, error: String(error) }));
  };
}
