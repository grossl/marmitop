// The defer port (ADR-045): run work after the HTTP response is sent.
//
// `TrackedDeferrer` (Bun, local) starts the promise at once and keeps it, so
// shutdown can wait for it. `WaitUntilDeferrer` (Vercel, ADR-047) hands it to
// `waitUntil`, so the function stays alive until it ends. Errors never escape:
// a deferred task logs and ends.

import { AsyncLocalStorage } from "node:async_hooks";

import type { Logger } from "./types";

export interface Deferrer {
  defer(task: () => Promise<void>): void;
}

function runLogged(task: () => Promise<void>, log: Logger): Promise<void> {
  return Promise.resolve()
    .then(task)
    .catch((error: unknown) => {
      log.error("deferred task failed", { error: (error as Error)?.message ?? "unknown" });
    });
}

export class TrackedDeferrer implements Deferrer {
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly log: Logger) {}

  defer(task: () => Promise<void>): void {
    const run = runLogged(task, this.log).finally(() => this.running.delete(run));
    this.running.add(run);
  }

  /** Tasks still running. */
  get size(): number {
    return this.running.size;
  }

  /** Resolves when every task started so far (and any they start) has ended. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }
}

/**
 * One `waitUntil` per task that a request defers. A task that such a task starts (an AI reply's
 * send) joins it, so the function never ends between the two. Requests stay apart: a task waits
 * for its own children only.
 */
export class WaitUntilDeferrer implements Deferrer {
  private readonly scope = new AsyncLocalStorage<Promise<void>[]>();

  constructor(
    private readonly waitUntil: (promise: Promise<unknown>) => void,
    private readonly log: Logger,
  ) {}

  defer(task: () => Promise<void>): void {
    const parent = this.scope.getStore();
    const children: Promise<void>[] = [];
    const run = this.scope
      .run(children, () => runLogged(task, this.log))
      .then(async () => {
        for (let child = children.shift(); child !== undefined; child = children.shift()) await child;
      });
    if (parent) parent.push(run);
    else this.waitUntil(run);
  }
}
