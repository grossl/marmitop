// The defer port (ADR-045): run work after the HTTP response is sent.
//
// On Bun (Fly), `TrackedDeferrer` starts the promise at once and keeps it, so
// shutdown can wait for it. A Vercel adapter (ADR-046, if chosen) wraps
// `waitUntil`. Errors never escape: a deferred task logs and ends.

import type { Logger } from "./types";

export interface Deferrer {
  defer(task: () => Promise<void>): void;
}

export class TrackedDeferrer implements Deferrer {
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly log: Logger) {}

  defer(task: () => Promise<void>): void {
    const run = Promise.resolve()
      .then(task)
      .catch((error: unknown) => {
        this.log.error("deferred task failed", { error: (error as Error)?.message ?? "unknown" });
      })
      .finally(() => this.running.delete(run));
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
