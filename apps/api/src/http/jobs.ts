// Jobs in the api (ADR-045). The middleware collects the jobs each request
// enqueued and kicks them after the handler returns, so a webhook's `200`
// never waits for a send or an AI turn.

import type { Kick } from "@mt/db";
import { collectKicks } from "@mt/db";
import type { DrainOptions, DrainResult } from "@mt/jobs";
import type { MiddlewareHandler } from "hono";

export interface ApiJobs {
  /** Runs kicks in the background. Never throws. */
  schedule(kicks: readonly Kick[]): void;
  /** Starts a drain in the background. Returns false when one already runs in this process. */
  startDrain(options: DrainOptions): boolean;
  /** Shared with pg_cron and the dashboard. Null: `/internal/jobs/*` answers 404. */
  readonly internalSecret: string | null;
  readonly drainDeadlineMs: number;
  /** `GET /internal/jobs/health`. */
  health(): Promise<JobsHealth>;
}

/** ADR-047, 11.operations.md: alert when a due job has waited this long. The drain runs every 10 s. */
export const STALLED_AFTER_SEC = 120;

export interface QueueDepth {
  readonly queue: string;
  readonly length: number;
  /** Seconds the longest-waiting due message has waited. Null: nothing is due. */
  readonly overdueSec: number | null;
}

export interface JobsHealth {
  /** False when the api has no ANTHROPIC_API_KEY and leaves mt_ai_turns alone (development). */
  readonly ai: boolean;
  /** A due job waited past STALLED_AFTER_SEC: drains do not arrive, or they fail. */
  readonly stalled: boolean;
  readonly queues: readonly QueueDepth[];
}

export function isStalled(queues: readonly QueueDepth[]): boolean {
  return queues.some((q) => q.overdueSec !== null && q.overdueSec > STALLED_AFTER_SEC);
}

/** Wraps the whole request: kicks from a rolled-back transaction are claimed by nobody. */
export function kickMiddleware(jobs: ApiJobs): MiddlewareHandler {
  return async (_c, next) => {
    const { kicks } = await collectKicks(() => next());
    if (kicks.length > 0) jobs.schedule(kicks);
  };
}

/** One drain at a time per process; overlapping cron calls are dropped, not queued. */
export function singleFlightDrain(
  drain: (options: DrainOptions) => Promise<DrainResult>,
  defer: (task: () => Promise<void>) => void,
  onDone: (result: DrainResult) => void,
): (options: DrainOptions) => boolean {
  let running = false;
  return (options) => {
    if (running) return false;
    running = true;
    defer(async () => {
      try {
        onDone(await drain(options));
      } finally {
        running = false;
      }
    });
    return true;
  };
}
