// QueueWorker: runs pgmq jobs (ADR-007, ADR-045, 04.architecture.md "Job framework").
//
// Three entry points share `process` (attempt row, retry schedule, archive):
//   start()          one poll loop per registered queue (the worker app)
//   runOne(q, id)    claims one message with mt.claim_job and runs it (a kick)
//   drain(opts)      reads every queue until empty or the deadline (the pg_cron backstop)
//
// The poll loop: one loop per registered queue. Each tick reads up to `batchSize` messages
// with the queue's visibility timeout and runs them through a semaphore shared
// by all queues (`MT_WORKER_CONCURRENCY`). For each message:
//
//   parse payload ─ invalid ─▶ archive, log (no attempt row: no trusted tenant)
//        │
//   resolve handler ─ none ─▶ archive, log
//        │
//   run ─▶ ok    ─▶ attempt `ok`, archive
//        ─▶ retry ─▶ attempt `transient_error`; next delay from core
//                    `decideAfterFailure`: re-send with attempt + 1 and archive,
//                    or after the sixth attempt call `onExhausted` and archive
//                    A periodic handler (ADR-034) archives at once: the next tick retries
//        ─▶ fail  ─▶ attempt `permanent_error`, archive
//        ─▶ throw ─▶ treated as retry `internal_error`
//
// A crash between read and complete leaves the message invisible until the
// visibility timeout; then it runs again. Handlers are idempotent, except the
// WhatsApp send, which claims its message row before the call (ADR-017).

import { decideAfterFailure } from "@mt/core";
import { collectKicks, type Kick, type QueueMessage, type QueueName } from "@mt/db";

import type { HandlerRegistry } from "./registry";
import type { AttemptRecord, JobContext, JobOutcome, Logger, QueueClient } from "./types";

export interface QueueWorkerOptions {
  readonly client: QueueClient;
  readonly registry: HandlerRegistry;
  readonly log: Logger;
  /** Jobs running at once across all queues. Default 4. */
  readonly concurrency?: number;
  /** Messages per read. Default: the concurrency. */
  readonly batchSize?: number;
  /** Pause after an empty read. Default 1000 ms. */
  readonly idleDelayMs?: number;
  /** Pause after a failed read (database down). Default 5000 ms. */
  readonly errorDelayMs?: number;
  /** Milliseconds clock for drain deadlines. Injected in tests. */
  readonly now?: () => number;
  /**
   * Receives the jobs a finished job enqueued (an AI reply's send, a relock, a retry), so the
   * caller can run them at once (ADR-045). Unset: they wait for a read.
   */
  readonly onKicks?: (kicks: readonly Kick[]) => void;
}

/** What `runOne` did. `not_claimed`: gone, held by a drain or another kick, or still delayed. */
export type RunOneResult = "ran" | "not_claimed" | "unknown_queue" | "stopped";

export interface DrainOptions {
  /** Stop reading new messages after this many milliseconds. Running jobs still finish. */
  readonly deadlineMs: number;
  /** Queues to read. Default: every registered queue. */
  readonly queues?: readonly QueueName[];
}

export interface DrainResult {
  /** Jobs run by this drain. */
  readonly processed: number;
  readonly durationMs: number;
  /** True when the deadline stopped a queue that still had messages. */
  readonly timedOut: boolean;
  /** Queues whose read failed. */
  readonly failedQueues: readonly QueueName[];
}

export interface WorkerHealth {
  readonly status: "ok" | "stopping" | "stopped" | "idle";
  readonly queues: readonly QueueName[];
  readonly inFlight: number;
  readonly processed: number;
  readonly failed: number;
  readonly lastTickAt: string | null;
}

class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly limit: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
  }
  release(): void {
    this.active--;
    this.waiting.shift()?.();
  }
}

export class QueueWorker {
  private readonly client: QueueClient;
  private readonly registry: HandlerRegistry;
  private readonly log: Logger;
  private readonly batchSize: number;
  private readonly idleDelayMs: number;
  private readonly errorDelayMs: number;
  private readonly now: () => number;
  private readonly onKicks: ((kicks: readonly Kick[]) => void) | undefined;
  private readonly slots: Semaphore;
  private readonly abort = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();
  private loops: Promise<void>[] = [];
  private state: WorkerHealth["status"] = "idle";
  private processed = 0;
  private failed = 0;
  private lastTickAt: Date | null = null;

  constructor(options: QueueWorkerOptions) {
    const concurrency = Math.max(1, options.concurrency ?? 4);
    this.client = options.client;
    this.registry = options.registry;
    this.log = options.log;
    this.batchSize = Math.max(1, options.batchSize ?? concurrency);
    this.idleDelayMs = options.idleDelayMs ?? 1000;
    this.errorDelayMs = options.errorDelayMs ?? 5000;
    this.now = options.now ?? Date.now;
    this.onKicks = options.onKicks;
    this.slots = new Semaphore(concurrency);
  }

  start(): void {
    if (this.state === "ok") return;
    this.state = "ok";
    this.loops = this.registry.queues().map((queue) => this.loop(queue));
    this.log.info("worker started", { queues: this.registry.queues() });
  }

  /** Graceful shutdown: no new reads, wait for running jobs. */
  async stop(): Promise<void> {
    if (this.state === "stopped") return;
    this.state = "stopping";
    this.abort.abort();
    await Promise.all(this.loops);
    await Promise.all([...this.inFlight]);
    this.state = "stopped";
    this.log.info("worker stopped", { processed: this.processed });
  }

  health(): WorkerHealth {
    return {
      status: this.state,
      queues: this.registry.queues(),
      inFlight: this.inFlight.size,
      processed: this.processed,
      failed: this.failed,
      lastTickAt: this.lastTickAt?.toISOString() ?? null,
    };
  }

  private async loop(queue: QueueName): Promise<void> {
    while (this.state === "ok") {
      let count = 0;
      try {
        count = await this.tick(queue);
      } catch (error) {
        this.log.error("queue read failed", { queue, error: (error as Error).message });
        await this.pause(this.errorDelayMs);
        continue;
      }
      if (count === 0) await this.pause(this.idleDelayMs);
    }
  }

  private pause(ms: number): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.abort.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  /** One read and the processing of what it returned. Returns the number of messages read. */
  async tick(queue: QueueName): Promise<number> {
    this.lastTickAt = new Date();
    const messages = await this.client.read(queue, this.registry.visibilityTimeoutSeconds(queue), this.batchSize);
    await Promise.all(messages.map((m) => this.track(queue, m)));
    return messages.length;
  }

  /**
   * A kick (ADR-045): claims this one message and runs it. A message that a drain, a poll loop, or
   * another kick holds is left alone, so a job never runs twice at once.
   */
  async runOne(queue: QueueName, msgId: number): Promise<RunOneResult> {
    if (this.state === "stopping" || this.state === "stopped") return "stopped";
    if (!this.registry.queues().includes(queue)) return "unknown_queue";
    const m = await this.client.claim(queue, msgId, this.registry.visibilityTimeoutSeconds(queue));
    if (m === null) return "not_claimed";
    await this.track(queue, m);
    return "ran";
  }

  /**
   * The backstop (ADR-045): reads each queue until it is empty or `deadlineMs` passes, then waits for
   * the jobs it started. Queues run side by side and share the concurrency limit. A failed read stops
   * that queue only.
   */
  async drain(options: DrainOptions): Promise<DrainResult> {
    const started = this.now();
    const before = this.processed;
    let timedOut = false;
    const failedQueues: QueueName[] = [];
    const queues = options.queues ?? this.registry.queues();
    await Promise.all(
      queues.map(async (queue) => {
        while (this.state !== "stopping" && this.state !== "stopped") {
          if (this.now() - started >= options.deadlineMs) {
            timedOut = true;
            return;
          }
          let count: number;
          try {
            count = await this.tick(queue);
          } catch (error) {
            this.log.error("queue read failed", { queue, error: (error as Error).message });
            failedQueues.push(queue);
            return;
          }
          if (count === 0) return;
        }
      }),
    );
    return { processed: this.processed - before, durationMs: this.now() - started, timedOut, failedQueues };
  }

  /** Runs one read or claimed message under the concurrency limit and tracks it for `stop()`. */
  private async track(queue: QueueName, m: QueueMessage<unknown>): Promise<void> {
    await this.slots.acquire();
    const run = collectKicks(() => this.process(queue, m))
      .then(({ kicks }) => {
        if (kicks.length > 0) this.onKicks?.(kicks);
      })
      .finally(() => this.slots.release());
    this.inFlight.add(run);
    try {
      await run;
    } finally {
      this.inFlight.delete(run);
    }
  }

  private async process(queue: QueueName, m: QueueMessage<unknown>): Promise<void> {
    const handler = this.registry.resolve(queue, m.message);
    if (!handler) {
      this.log.error("no handler for message; archived", { queue, msgId: m.msgId });
      await this.client.complete({ queue, msgId: m.msgId, attempt: null });
      return;
    }
    const parsed = handler.schema.safeParse(m.message);
    if (!parsed.success) {
      this.log.error("invalid payload; archived", { queue, msgId: m.msgId, handler: handler.name });
      await this.client.complete({ queue, msgId: m.msgId, attempt: null });
      return;
    }
    const payload = parsed.data;
    const ctx: JobContext<typeof payload> = {
      queue,
      msgId: m.msgId,
      payload,
      attempt: payload.attempt ?? 1,
      readCount: m.readCount,
      signal: this.abort.signal,
    };

    const started = performance.now();
    let outcome: JobOutcome;
    try {
      outcome = await handler.run(ctx);
    } catch (error) {
      this.log.error("handler threw", {
        queue,
        msgId: m.msgId,
        handler: handler.name,
        error: (error as Error).message,
      });
      outcome = { kind: "retry", errorCode: "internal_error" };
    }
    const durationMs = Math.max(0, Math.round(performance.now() - started));
    this.processed++;

    const attempt = (o: AttemptRecord["outcome"], errorCode: string | null, httpStatus?: number): AttemptRecord => ({
      restaurantId: payload.restaurantId,
      subjectType: handler.subjectType,
      subjectId: handler.subjectId(payload),
      attemptNo: ctx.attempt,
      outcome: o,
      httpStatus: httpStatus ?? null,
      errorCode,
      durationMs,
    });

    if (outcome.kind === "ok") {
      await this.client.complete({ queue, msgId: m.msgId, attempt: attempt("ok", null, outcome.httpStatus) });
      return;
    }
    if (outcome.kind === "fail") {
      this.failed++;
      this.log.warn("job failed", { queue, msgId: m.msgId, handler: handler.name, errorCode: outcome.errorCode });
      await this.client.complete({
        queue,
        msgId: m.msgId,
        attempt: attempt("permanent_error", outcome.errorCode, outcome.httpStatus),
      });
      return;
    }

    const record = attempt("transient_error", outcome.errorCode, outcome.httpStatus);
    if (handler.periodic === true) {
      // ADR-034: no backoff; the schedule enqueues a fresh job on the next tick.
      this.failed++;
      this.log.warn("periodic job failed; next tick retries", {
        queue,
        msgId: m.msgId,
        handler: handler.name,
        errorCode: outcome.errorCode,
      });
      await this.client.complete({ queue, msgId: m.msgId, attempt: record });
      return;
    }

    const decision = decideAfterFailure({
      attemptNo: ctx.attempt,
      failure: "transient",
      ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
    });
    if (decision.action === "retry") {
      await this.client.complete({
        queue,
        msgId: m.msgId,
        attempt: record,
        retry: { payload: { ...payload, attempt: ctx.attempt + 1 }, delaySeconds: Math.ceil(decision.delayMs / 1000) },
      });
      return;
    }
    this.failed++;
    this.log.warn("job exhausted", { queue, msgId: m.msgId, handler: handler.name, errorCode: outcome.errorCode });
    try {
      await handler.onExhausted?.(ctx, { errorCode: outcome.errorCode });
    } catch (error) {
      this.log.error("onExhausted threw", { queue, msgId: m.msgId, error: (error as Error).message });
    }
    await this.client.complete({ queue, msgId: m.msgId, attempt: record });
  }
}
