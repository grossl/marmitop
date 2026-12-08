// covers ADR-045 "Kicks": every job a request enqueues reaches the runtime after the handler ends.
// Needs the local stack (`bun run dev:stack`) or TEST_DATABASE_URL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FixedClock } from "@mt/core";
import { type Db, type Kick, QUEUES, sendJob } from "@mt/db";
import { asService, createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";
import { MemoryUatisInboundStore } from "@mt/http/testing";

import { createApp } from "../app";

let db: Db;
let a: RestaurantFixture;
const quiet = { info() {}, warn() {}, error() {} };

beforeAll(async () => {
  db = await createTestDb();
  a = await seedRestaurant(db, "api-kicks");
});

afterAll(async () => {
  await db.end();
});

function appWithKicks() {
  const scheduled: Kick[] = [];
  const app = createApp({
    clock: new FixedClock(new Date()),
    uatisInbound: new MemoryUatisInboundStore(),
    log: quiet,
    jobs: {
      schedule: (k) => scheduled.push(...k),
      startDrain: () => true,
      internalSecret: null,
      drainDeadlineMs: 1,
      health: async () => ({ ai: false, lastDrainAt: null, drainStale: false, queues: [] }),
    },
  });
  return { app, scheduled };
}

const outbound = () => ({ v: 1, restaurantId: a.restaurantId, messageId: a.messageId });

describe("kick middleware", () => {
  test("a request's enqueued jobs are scheduled once the handler returns", async () => {
    const { app, scheduled } = appWithKicks();
    let ids: number[] = [];
    app.post("/test/enqueue", async (c) => {
      ids = await asService(db, a.systemCtx, async (tx) => [
        await sendJob(tx, QUEUES.outboundMessages, outbound()),
        await sendJob(tx, QUEUES.outboundMessages, outbound(), 3),
      ]);
      expect(scheduled).toEqual([]);
      return c.json({ ok: true });
    });
    expect((await app.request("/test/enqueue", { method: "POST" })).status).toBe(200);
    expect(scheduled).toEqual([
      { queue: QUEUES.outboundMessages, msgId: ids[0] ?? -1, delaySeconds: 0 },
      { queue: QUEUES.outboundMessages, msgId: ids[1] ?? -1, delaySeconds: 3 },
    ]);
  });

  test("requests do not share kicks", async () => {
    const { app, scheduled } = appWithKicks();
    app.post("/test/one", async (c) => {
      await asService(db, a.systemCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound()));
      return c.json({ ok: true });
    });
    app.post("/test/none", (c) => c.json({ ok: true }));
    await Promise.all([
      app.request("/test/one", { method: "POST" }),
      app.request("/test/none", { method: "POST" }),
      app.request("/test/one", { method: "POST" }),
    ]);
    expect(scheduled).toHaveLength(2);
  });
});
