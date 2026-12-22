// covers FR-271
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { confirmButtonId, FakeGateway, GatewayError, ScriptedAssistantModel } from "@mt/core";
import type { Db } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";
import type { AiTurnJob } from "@mt/schemas";

import type { ServiceDeps } from "../../deps";
import { createTestServiceDeps, userCtx } from "../../testing";
import { connectWhatsApp } from "../admin/integrations";
import { runAiTurn } from "./turn";
import { showTypingForTrigger } from "./typing";

let db: Db;
let deps: ServiceDeps;
let a: RestaurantFixture;
let gateway: FakeGateway;
let t = Date.parse("2026-10-13T15:00:00Z");

async function inbound(externalId: string | null, replyId: string | null = null): Promise<AiTurnJob> {
  t += 1000;
  const [m] = await db<{ id: string }[]>`
    insert into public.messages (restaurant_id, conversation_id, direction, body, status, external_id, reply_id, created_at)
    values (${a.restaurantId}, ${a.conversationId}, 'in', 'oi', 'delivered', ${externalId}, ${replyId}, ${new Date(t)})
    returning id`;
  return {
    v: 1,
    restaurantId: a.restaurantId,
    conversationId: a.conversationId,
    triggerMessageId: m!.id,
    enqueuedAt: new Date(t).toISOString(),
  };
}

beforeAll(async () => {
  db = await createTestDb();
  deps = createTestServiceDeps(db, {
    clock: { now: () => new Date(t) },
    gateways: {
      whatsapp: () => gateway,
      invoices: () => {
        throw new Error("not used");
      },
    },
  });
  gateway = new FakeGateway();
  a = await seedRestaurant(db, "typing-a");
  await connectWhatsApp(deps, userCtx(a.restaurantId, a.adminId, "admin"), {
    baseUrl: "http://127.0.0.1:4010",
    apiKey: "obk_test_typing",
    webhookSecret: "whsec_typing_secret",
    phoneNumberId: "pn-typing",
  });
  await db`insert into public.ai_settings (restaurant_id, enabled) values (${a.restaurantId}, true)
           on conflict (restaurant_id) do update set enabled = true`;
  await db`update public.messages set created_at = ${new Date(t - 3_600_000)} where conversation_id = ${a.conversationId}`;
});
beforeEach(async () => {
  gateway = new FakeGateway();
  await db`update public.conversations set ai_mode = 'auto', ai_pause_reason = null, ai_turn_claimed_at = null where id = ${a.conversationId}`;
});
afterAll(async () => db.end());

describe("typing indicator", () => {
  test("goes out once, for the trigger message", async () => {
    const job = await inbound("typing-msg-1");
    const model = new ScriptedAssistantModel([
      { tools: [{ name: "search_menu", input: { query: null } }] },
      { text: "Oi! O que vai querer?" },
    ]);
    expect(await runAiTurn(deps, model, job)).toMatchObject({ status: "replied" });
    expect(gateway.typing).toEqual(["typing-msg-1"]);
  });
  test("a failure does not affect the turn, and warns with no customer text", async () => {
    gateway.typingError = GatewayError.http(404, "not_found");
    const warnings: string[][] = [];
    const out = await runAiTurn(deps, new ScriptedAssistantModel([{ text: "Oi!" }]), await inbound("typing-msg-2"), {
      onWarning: (...args) => void warnings.push(args),
    });
    expect(out).toMatchObject({ status: "replied" });
    expect(warnings).toEqual([["ai.typing_failed", "http"]]);
  });
  test("a slow call stops at the timeout", async () => {
    gateway.typingDelayMs = 500;
    const warnings: string[][] = [];
    const started = Date.now();
    await showTypingForTrigger(deps, await inbound("typing-msg-3"), (...args) => void warnings.push(args), 20);
    expect(Date.now() - started).toBeLessThan(400);
    expect(warnings).toEqual([["ai.typing_failed", "timeout"]]);
  });
  test("no external id: no call and no warning", async () => {
    const warnings: string[][] = [];
    await showTypingForTrigger(deps, await inbound(null), (...args) => void warnings.push(args));
    expect(gateway.typing).toEqual([]);
    expect(warnings).toEqual([]);
  });
  test("a tap that does not reach the model shows nothing", async () => {
    await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
    const [cart] = await db<{ id: string }[]>`
      insert into public.ai_carts (restaurant_id, conversation_id, status, fulfillment, order_id)
      values (${a.restaurantId}, ${a.conversationId}, 'placed', 'pickup', ${a.orderId}) returning id`;
    const job = await inbound("typing-msg-5", confirmButtonId(cart!.id, 1));
    expect(await runAiTurn(deps, new ScriptedAssistantModel([]), job)).toMatchObject({ status: "silent" });
    expect(gateway.typing).toEqual([]);
  });
});
