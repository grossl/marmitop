// covers ADR-045 (single-flight drain)
import { describe, expect, test } from "bun:test";
import type { DrainResult } from "@mt/jobs";

import { singleFlightDrain } from "./jobs";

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
