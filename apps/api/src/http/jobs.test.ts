// covers ADR-045 (single-flight drain), ADR-047 (stalled queues)
import { describe, expect, test } from "bun:test";
import type { DrainResult } from "@mt/jobs";

import { isStalled, STALLED_AFTER_SEC, singleFlightDrain } from "./jobs";

const result: DrainResult = { processed: 1, durationMs: 1, timedOut: false, failedQueues: [] };

describe("singleFlightDrain", () => {
  test("drops a drain while one runs, and allows the next after it ends", async () => {
    let finish: () => void = () => {};
    const tasks: Promise<void>[] = [];
    const done: DrainResult[] = [];
    const start = singleFlightDrain(
      () =>
        new Promise<DrainResult>((resolve) => {
          finish = () => resolve(result);
        }),
      (task) => {
        tasks.push(task());
      },
      (r) => done.push(r),
    );
    expect(start({ deadlineMs: 1 })).toBe(true);
    expect(start({ deadlineMs: 1 })).toBe(false);
    finish();
    await Promise.all(tasks);
    expect(done).toEqual([result]);
    expect(start({ deadlineMs: 1 })).toBe(true);
  });
});

describe("isStalled", () => {
  const queue = (overdueSec: number | null) => ({ queue: "mt_sync", length: 1, overdueSec });

  test("only a message due for longer than the limit stalls", () => {
    expect(isStalled([])).toBe(false);
    expect(isStalled([queue(null), queue(STALLED_AFTER_SEC)])).toBe(false);
    expect(isStalled([queue(null), queue(STALLED_AFTER_SEC + 1)])).toBe(true);
  });
});
