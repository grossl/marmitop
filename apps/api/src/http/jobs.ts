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

/** ADR-045, 11.operations.md: alert when no drain started for this long. */
export const DRAIN_STALE_MS = 120_000;

export interface QueueDepth {
  readonly queue: string;
  readonly length: number;
  readonly oldestAgeSec: number | null;
}

export interface JobsHealth {
  /** False when the api has no ANTHROPIC_API_KEY and leaves mt_ai_turns to the worker. */
  readonly ai: boolean;
  readonly lastDrainAt: string | null;
  /** No drain within DRAIN_STALE_MS (after the first DRAIN_STALE_MS of uptime). */
  readonly drainStale: boolean;
  readonly queues: readonly QueueDepth[];
}

export function isDrainStale(now: number, startedAt: number, lastDrainAt: number | null): boolean {
  return now - (lastDrainAt ?? startedAt) > DRAIN_STALE_MS;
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
  onStart?: () => void,
): (options: DrainOptions) => boolean {
  let running = false;
  return (options) => {
    if (running) return false;
    running = true;
    onStart?.();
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
