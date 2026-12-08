// covers ADR-045 phase 3: a customer message gets its AI reply with no worker process.
// Signed Uatis push → apps/api → ingest + enqueueAiTurn → kick after the 3 s debounce → runAiTurn
// (scripted model) → reply row + mt_outbound_messages → kick → WhatsApp send. No poll loop, no drain.
// Needs the local stack (`bun run dev:stack`) or TEST_DATABASE_URL. Takes about 4 seconds.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FakeGateway, ScriptedAssistantModel, signWebhook } from "@mt/core";
import type { Db } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";
import { connectWhatsApp, createDbUatisInboundStore, type GatewayFactory, type ServiceDeps } from "@mt/http";
import { createTestServiceDeps, userCtx } from "@mt/http/testing";
import { buildRegistry, createJobRuntime, PgmqQueueClient, TrackedDeferrer } from "@mt/jobs";

import { createApp } from "./app";

const SECRET = "whsec_ai_without_worker_0000";
const REPLY = "Oi! Temos marmita hoje sim. O que vai querer?";
const quiet = { info() {}, warn() {}, error() {} };
const clock = { now: () => new Date() };

let db: Db;
let deps: ServiceDeps;
let gateway: FakeGateway;
let a: RestaurantFixture;

beforeAll(async () => {
  db = await createTestDb();
  gateway = new FakeGateway({ clock });
  const gateways: GatewayFactory = {
    whatsapp: () => gateway,
    invoices: () => {
      throw new Error("no invoices here");
    },
  };
  deps = createTestServiceDeps(db, { clock, gateways });
  a = await seedRestaurant(db, "ai-no-worker");
  for (let weekday = 0; weekday <= 6; weekday++) {
    await db`insert into public.business_hours (restaurant_id, weekday, enabled, opens_at, closes_at)
             values (${a.restaurantId}, ${weekday}, true, '00:00', '23:59')
             on conflict (restaurant_id, weekday) do update set enabled = true, opens_at = '00:00', closes_at = '23:59'`;
  }
  await db`update public.restaurants set plan_code = 'free' where id = ${a.restaurantId}`;
  await db`insert into public.ai_settings (restaurant_id, enabled) values (${a.restaurantId}, true)
           on conflict (restaurant_id) do update set enabled = true`;
  await connectWhatsApp(deps, userCtx(a.restaurantId, a.adminId, "admin"), {
    baseUrl: "http://127.0.0.1:4010",
    apiKey: "obk_test_ai_no_worker",
    webhookSecret: SECRET,
    phoneNumberId: "pn-ai-no-worker",
  });
});

afterAll(async () => {
  await db.end();
});

function pushBody(text: string, from: string): string {
  const now = new Date().toISOString();
  return JSON.stringify({
    id: crypto.randomUUID(),
    type: "message.created",
    created_at: now,
    organization_id: "org-local",
    data: {
      message: {
        id: crypto.randomUUID(),
        conversation_id: crypto.randomUUID(),
        direction: "in",
        content: { version: "1", type: "text", kind: "text", text },
        status: { state: "received", errors: [] },
        contact_address: from,
        created_at: now,
      },
    },
  });
}

describe("AI reply without the worker", () => {
  test("the webhook's kicks run the turn and send the reply", async () => {
    const model = new ScriptedAssistantModel([{ text: REPLY }]);
    const defer = new TrackedDeferrer(quiet);
    const runtime = createJobRuntime({
      client: new PgmqQueueClient(db, deps.contextOptions),
      registry: buildRegistry(deps, quiet, model),
      defer,
      log: quiet,
    });
    const app = createApp({
      clock,
      log: quiet,
      uatisInbound: createDbUatisInboundStore(deps),
      jobs: {
        schedule: (k) => runtime.schedule(k),
        startDrain: () => false,
        internalSecret: null,
        drainDeadlineMs: 1,
        health: async () => ({ ai: true, lastDrainAt: null, drainStale: false, queues: [] }),
      },
    });

    const from = `5511970${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
    const body = pushBody("oi, tem marmita hoje?", from);
    const started = Date.now();
    const res = await app.request(`/v1/webhooks/uatis/${a.restaurantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Uatis-Signature": signWebhook(SECRET, Math.floor(Date.now() / 1000), body),
        "X-Uatis-Event": "message.created",
        "X-Uatis-Delivery": (JSON.parse(body) as { id: string }).id,
      },
      body,
    });
    expect(res.status).toBe(200);
    // The 200 does not wait for the 3-second debounce or the turn.
    expect(Date.now() - started).toBeLessThan(2000);

    await defer.idle();

    const [run] = await db<{ status: string; id: string }[]>`
      select status, id from public.ai_runs where restaurant_id = ${a.restaurantId} order by started_at desc limit 1`;
    expect(run?.status).toBe("replied");
    const [reply] = await db<{ body: string; status: string; external_id: string | null }[]>`
      select body, status, external_id from public.messages
      where restaurant_id = ${a.restaurantId} and ai_run_id = ${run?.id ?? ""}`;
    expect(reply).toMatchObject({ body: REPLY, status: "sent" });
    expect(reply?.external_id).not.toBeNull();
    expect(gateway.sentTexts.map((s) => s.body)).toContain(REPLY);
    // Nothing of this restaurant is left for a worker or a drain. (Other packages share the test
    // database and its queues, so count only this restaurant's jobs.)
    const [left] = await db<{ n: number }[]>`
      select ((select count(*) from pgmq.q_mt_ai_turns where message->>'restaurantId' = ${a.restaurantId})
            + (select count(*) from pgmq.q_mt_outbound_messages where message->>'restaurantId' = ${a.restaurantId}))::int as n`;
    expect(left?.n).toBe(0);
  }, 20_000);
});
