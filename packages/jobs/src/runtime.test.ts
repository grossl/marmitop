// covers ADR-045 ("Kicks": delay, skip rules, defer port)
import { describe, expect, test } from "bun:test";
import { QUEUES } from "@mt/db";
import { z } from "zod";

import { TrackedDeferrer, WaitUntilDeferrer } from "./framework/defer";
import { MemoryQueue } from "./framework/memory-queue";
import { HandlerRegistry } from "./framework/registry";
import type { JobHandler } from "./framework/types";
import { createJobRuntime, KICK_DELAY_MARGIN_MS, MAX_KICK_DELAY_SECONDS } from "./runtime";

const R = "3f6c1a0e-7a3b-4b1e-9c53-1f3f6d0f6a11";
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const schema = z.object({ v: z.literal(1), restaurantId: z.string().uuid(), op: z.literal("whatsapp_reconcile") });
const job = { v: 1, restaurantId: R, op: "whatsapp_reconcile" };

function setup() {
  const ran: number[] = [];
  const handler: JobHandler<z.infer<typeof schema>> = {
    name: "test.sync",
    queue: QUEUES.sync,
    op: "whatsapp_reconcile",
    schema,
    subjectType: "sync",
    subjectId: () => null,
    run: async (ctx) => {
      ran.push(ctx.msgId);
      return { kind: "ok" };
    },
  };
  const queue = new MemoryQueue();
  const defer = new TrackedDeferrer(quiet);
  const slept: number[] = [];
  const runtime = createJobRuntime({
    client: queue,
    registry: new HandlerRegistry().register(handler),
    defer,
    log: quiet,
    sleep: async (ms) => {
      slept.push(ms);
      queue.now += ms;
    },
  });
  return { queue, defer, runtime, ran, slept };
}

describe("JobRuntime.schedule", () => {
  test("runs a kick in the background, after its delay", async () => {
    const { queue, defer, runtime, ran, slept } = setup();
    const now = queue.send(QUEUES.sync, job);
    const later = queue.send(QUEUES.sync, job, 3);
    runtime.schedule([
      { queue: QUEUES.sync, msgId: now, delaySeconds: 0 },
      { queue: QUEUES.sync, msgId: later, delaySeconds: 3 },
    ]);
    await defer.idle();
    expect(ran.sort()).toEqual([now, later]);
    expect(slept).toEqual([3000 + KICK_DELAY_MARGIN_MS]);
  });

  test("leaves long delays and unregistered queues to the drain", async () => {
    const { queue, defer, runtime, ran } = setup();
    const retry = queue.send(QUEUES.sync, job, MAX_KICK_DELAY_SECONDS + 5);
    const other = queue.send(QUEUES.outboundMessages, { v: 1, restaurantId: R, messageId: R });
    runtime.schedule([
      { queue: QUEUES.sync, msgId: retry, delaySeconds: MAX_KICK_DELAY_SECONDS + 5 },
      { queue: QUEUES.outboundMessages, msgId: other, delaySeconds: 0 },
    ]);
    expect(defer.size).toBe(0);
    await defer.idle();
    expect(ran).toEqual([]);
  });

  test("a kick for a message a drain already ran does nothing", async () => {
    const { queue, defer, runtime, ran } = setup();
    const id = queue.send(QUEUES.sync, job);
    await runtime.drain({ deadlineMs: 1000 });
    runtime.schedule([{ queue: QUEUES.sync, msgId: id, delaySeconds: 0 }]);
    await defer.idle();
    expect(ran).toEqual([id]);
  });
});

describe("TrackedDeferrer", () => {
  test("logs a failed task and keeps going", async () => {
    const errors: string[] = [];
    const defer = new TrackedDeferrer({ ...quiet, error: (m) => errors.push(m) });
    let done = false;
    defer.defer(async () => {
      throw new Error("boom");
    });
    defer.defer(async () => {
      done = true;
    });
    await defer.idle();
    expect(done).toBe(true);
    expect(errors).toEqual(["deferred task failed"]);
    expect(defer.size).toBe(0);
  });

  test("idle waits for tasks that a task starts", async () => {
    const defer = new TrackedDeferrer(quiet);
    const order: string[] = [];
    defer.defer(async () => {
      await Bun.sleep(5);
      defer.defer(async () => {
        await Bun.sleep(5);
        order.push("child");
      });
      order.push("parent");
    });
    await defer.idle();
    expect(order).toEqual(["parent", "child"]);
  });
});

// covers ADR-047
describe("WaitUntilDeferrer", () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  test("the promise it hands over ends after the tasks that the task starts, at any depth", async () => {
    const held: Promise<unknown>[] = [];
    const defer = new WaitUntilDeferrer((p) => held.push(p), quiet);
    const order: string[] = [];
    defer.defer(async () => {
      defer.defer(async () => {
        await sleep(5);
        defer.defer(async () => {
          await sleep(5);
          order.push("grandchild");
        });
        order.push("child");
      });
      order.push("parent");
    });
    expect(held).toHaveLength(1);
    await held[0];
    expect(order).toEqual(["parent", "child", "grandchild"]);
  });

  test("tasks of separate requests do not wait for each other", async () => {
    const held: Promise<unknown>[] = [];
    const defer = new WaitUntilDeferrer((p) => held.push(p), quiet);
    let release: () => void = () => {};
    defer.defer(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    defer.defer(async () => {});
    expect(held).toHaveLength(2);
    await held[1];
    release();
    await held[0];
  });

  test("a failed task is logged and its promise still resolves", async () => {
    const held: Promise<unknown>[] = [];
    const errors: string[] = [];
    const defer = new WaitUntilDeferrer((p) => held.push(p), { ...quiet, error: (m) => errors.push(m) });
    defer.defer(async () => {
      throw new Error("boom");
    });
    await held[0];
    expect(errors).toEqual(["deferred task failed"]);
  });
});
