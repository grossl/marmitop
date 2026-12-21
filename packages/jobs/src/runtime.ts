// The in-process job runtime of apps/api (ADR-045 "Kicks", "Drain").
//
// One QueueWorker runs kicks and drains. A kick is a job that a
// request just enqueued: after commit the request hands its kicks to
// `schedule`, which defers each one, waits out its delay, and claims it with
// `runOne`. Jobs that a job enqueues (an AI reply's send, a 5 s relock) are
// kicked the same way. A delay over `maxKickDelaySeconds` (retries at 20 s,
// 1 m, ...) is left to the drain.

import type { Kick } from "@mt/db";

import type { Deferrer } from "./framework/defer";
import type { HandlerRegistry } from "./framework/registry";
import type { Logger, QueueClient } from "./framework/types";
import { type DrainOptions, type DrainResult, QueueWorker, type RunOneResult } from "./framework/worker";

/** ADR-045: a longer wait is cheaper in the drain than in a held request. */
export const MAX_KICK_DELAY_SECONDS = 15;
/** pgmq sets `vt` on its own clock; wait a little past it before the claim. */
export const KICK_DELAY_MARGIN_MS = 250;

export interface JobRuntimeOptions {
  readonly client: QueueClient;
  readonly registry: HandlerRegistry;
  readonly defer: Deferrer;
  readonly log: Logger;
  readonly concurrency?: number;
  readonly maxKickDelaySeconds?: number;
  /** Injected in tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface JobRuntime {
  /** Runs each kick after commit, in the background. Never throws. */
  schedule(kicks: readonly Kick[]): void;
  /** Runs one known message now (`POST /internal/jobs/run`). */
  runOne(queue: Kick["queue"], msgId: number): Promise<RunOneResult>;
  drain(options: DrainOptions): Promise<DrainResult>;
  /** Stops new runs and aborts running ones with the shutdown signal, then waits for them. */
  stop(): Promise<void>;
  readonly worker: QueueWorker;
}

export function createJobRuntime(options: JobRuntimeOptions): JobRuntime {
  const maxDelay = options.maxKickDelaySeconds ?? MAX_KICK_DELAY_SECONDS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const schedule = (kicks: readonly Kick[]): void => {
    for (const kick of kicks) {
      if (kick.delaySeconds > maxDelay) continue;
      if (!options.registry.queues().includes(kick.queue)) continue;
      options.defer.defer(async () => {
        if (kick.delaySeconds > 0) await sleep(kick.delaySeconds * 1000 + KICK_DELAY_MARGIN_MS);
        await worker.runOne(kick.queue, kick.msgId);
      });
    }
  };
  const worker = new QueueWorker({
    client: options.client,
    registry: options.registry,
    log: options.log,
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    onKicks: schedule,
  });
  return {
    schedule,
    runOne: (queue, msgId) => worker.runOne(queue, msgId),
    drain: (o) => worker.drain(o),
    stop: () => worker.stop(),
    worker,
  };
}
