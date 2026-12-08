// covers ADR-045 (internal job routes: secret, body, 202; kicks after each request)
import { beforeEach, describe, expect, test } from "bun:test";
import { FixedClock } from "@mt/core";
import type { Kick } from "@mt/db";
import { MemoryUatisInboundStore } from "@mt/http/testing";

import { createApp } from "../app";
import type { ApiJobs } from "../http/jobs";
import { INTERNAL_SECRET_HEADER } from "./internal";

const SECRET = "internal-secret-for-tests-0123456789";
const quiet = { info() {}, warn() {}, error() {} };

let scheduled: Kick[][];
let drains: number;
let drainFree: boolean;
let drainStale: boolean;

function app(secret: string | null = SECRET) {
  const jobs: ApiJobs = {
    schedule: (k) => scheduled.push([...k]),
    startDrain: () => {
      drains++;
      return drainFree;
    },
    internalSecret: secret,
    drainDeadlineMs: 40_000,
    health: async () => ({ ai: false, lastDrainAt: null, drainStale, queues: [] }),
  };
  return createApp({
    clock: new FixedClock(new Date()),
    uatisInbound: new MemoryUatisInboundStore(),
    log: quiet,
    jobs,
  });
}

const post = (a: ReturnType<typeof app>, path: string, body?: unknown, secret: string | null = SECRET) =>
  a.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret === null ? {} : { [INTERNAL_SECRET_HEADER]: secret }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  scheduled = [];
  drains = 0;
  drainFree = true;
  drainStale = false;
});

describe("POST /internal/jobs/run", () => {
  test("schedules the job and answers 202", async () => {
    const res = await post(app(), "/internal/jobs/run", { queue: "mt_outbound_messages", msgId: 42 });
    expect(res.status).toBe(202);
    expect(scheduled).toEqual([[{ queue: "mt_outbound_messages", msgId: 42, delaySeconds: 0 }]]);
  });

  test("refuses an unknown queue, a bad id, and a long delay", async () => {
    for (const body of [
      { queue: "public_x", msgId: 1 },
      { queue: "mt_sync", msgId: 0 },
      { queue: "mt_sync", msgId: 1, delaySeconds: 60 },
      "not json",
    ]) {
      expect((await post(app(), "/internal/jobs/run", body)).status).toBe(422);
    }
    expect(scheduled).toEqual([]);
  });

  test("a missing or wrong secret, or no configured secret, is a plain 404", async () => {
    const body = { queue: "mt_sync", msgId: 1 };
    for (const res of [
      await post(app(), "/internal/jobs/run", body, null),
      await post(app(), "/internal/jobs/run", body, `${SECRET}x`),
      await post(app(null), "/internal/jobs/run", body, SECRET),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: { code: "not_found", message: "Route not found." } });
    }
    expect(scheduled).toEqual([]);
  });
});

describe("POST /internal/jobs/drain", () => {
  test("starts a drain and answers 202 at once", async () => {
    const res = await post(app(), "/internal/jobs/drain");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: true });
    expect(drains).toBe(1);
  });

  test("says so when a drain already runs", async () => {
    drainFree = false;
    expect(await (await post(app(), "/internal/jobs/drain")).json()).toEqual({ started: false });
  });

  test("needs the secret", async () => {
    expect((await post(app(), "/internal/jobs/drain", undefined, "nope")).status).toBe(404);
    expect(drains).toBe(0);
  });
});

describe("without jobs", () => {
  test("the internal routes do not exist", async () => {
    const plain = createApp({
      clock: new FixedClock(new Date()),
      uatisInbound: new MemoryUatisInboundStore(),
      log: quiet,
    });
    expect((await post(plain as ReturnType<typeof app>, "/internal/jobs/drain")).status).toBe(404);
  });
});

describe("GET /internal/jobs/health", () => {
  const get = (secret: string | null = SECRET) =>
    app().request("/internal/jobs/health", { headers: secret === null ? {} : { [INTERNAL_SECRET_HEADER]: secret } });

  test("200 while drains arrive, 503 when they stopped", async () => {
    expect((await get()).status).toBe(200);
    drainStale = true;
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ drainStale: true });
  });

  test("needs the secret", async () => {
    expect((await get(null)).status).toBe(404);
  });
});
