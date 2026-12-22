// covers FR-269, FR-270, FR-196, NFR-001
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { confirmButtonId, ScriptedAssistantModel, type ScriptedStep } from "@mt/core";
import type { Db } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant, truncateQueues } from "@mt/db/test-harness";

import type { ServiceDeps } from "../../deps";
import { createTestServiceDeps } from "../../testing";
import { runAiTurn } from "./turn";

let db: Db;
let deps: ServiceDeps;
let a: RestaurantFixture;
let b: RestaurantFixture;
let t = Date.parse("2026-10-13T15:00:00Z");

const setOpen = async (open: boolean) => {
  for (let weekday = 0; weekday <= 6; weekday++)
    await db`insert into public.business_hours (restaurant_id, weekday, enabled, opens_at, closes_at)
             values (${a.restaurantId}, ${weekday}, ${open}, '00:00', '23:59')
             on conflict (restaurant_id, weekday) do update set enabled = ${open}, opens_at = '00:00', closes_at = '23:59'`;
};

/** Stores a customer message and runs its turn. */
async function say(body: string, steps: ScriptedStep[], replyId: string | null = null) {
  t += 1000;
  const [m] = await db<{ id: string }[]>`
    insert into public.messages (restaurant_id, conversation_id, direction, body, status, reply_id, created_at)
    values (${a.restaurantId}, ${a.conversationId}, 'in', ${body}, 'delivered', ${replyId}, ${new Date(t)}) returning id`;
  await db`update public.conversations set last_inbound_at = ${new Date(t)} where id = ${a.conversationId}`;
  const model = new ScriptedAssistantModel(steps);
  const out = await runAiTurn(deps, model, {
    v: 1,
    restaurantId: a.restaurantId,
    conversationId: a.conversationId,
    triggerMessageId: m!.id,
    enqueuedAt: new Date(t).toISOString(),
  });
  const [run] = await db<{ status: string; model_calls: number; billed_as: string | null }[]>`
    select status, model_calls, billed_as from public.ai_runs where id = ${out.runId}`;
  const [usage] = await db<{ n: number }[]>`
    select count(*)::int as n from public.usage_events where kind = 'ai.reply' and ref_id = ${m!.id}`;
  const texts = await db<{ body: string }[]>`
    select body from public.messages where ai_run_id = ${out.runId} order by created_at`;
  return { out, run: run!, usage: usage!.n, texts: texts.map((x) => x.body), model };
}

const cartStep = (quantity: number): ScriptedStep => ({
  tools: [
    {
      name: "update_cart",
      input: {
        items: [{ menu_item_id: a.menuItemId, size_id: a.menuItemSizeId, quantity, notes: null }],
        fulfillment: "pickup",
        address: null,
        customer_name: null,
        payment_method: "pix",
        change: null,
      },
    },
  ],
});
const SUMMARY: ScriptedStep = { tools: [{ name: "send_order_summary", input: {} }] };

/** One turn that ends with a summary. Returns the id of its Confirmar button. */
async function summary(quantity = 1): Promise<string> {
  await say(`${quantity} marmita, retirada, pix`, [cartStep(quantity), SUMMARY, { text: "" }]);
  const [m] = await db<{ id: string }[]>`
    select interactive->'buttons'->0->>'id' as id from public.messages
    where conversation_id = ${a.conversationId} and interactive is not null order by created_at desc limit 1`;
  return m!.id;
}
/** Orders that existed before the test. */
let seen: string[] = [];
const allOrders = () =>
  db<{ id: string; code: string; payment_method: string; source: string }[]>`
    select id, code, payment_method, source from public.orders where restaurant_id = ${a.restaurantId}`;
const orders = async () => (await allOrders()).filter((o) => !seen.includes(o.id));

beforeAll(async () => {
  db = await createTestDb();
  deps = createTestServiceDeps(db, { clock: { now: () => new Date(t) } });
  a = await seedRestaurant(db, "tap-a");
  b = await seedRestaurant(db, "tap-b");
  await setOpen(true);
  await db`insert into public.ai_settings (restaurant_id, enabled) values (${a.restaurantId}, true)
           on conflict (restaurant_id) do update set enabled = true`;
  await db`update public.messages set created_at = ${new Date(t - 3_600_000)} where conversation_id = ${a.conversationId}`;
});
beforeEach(async () => {
  await truncateQueues(db);
  await db`update public.conversations set ai_mode = 'auto', ai_pause_reason = null, ai_turn_claimed_at = null where id = ${a.conversationId}`;
  await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
  seen = (await allOrders()).map((o) => o.id);
  await db`delete from public.automatic_messages where restaurant_id = ${a.restaurantId} and kind = 'order_received'`;
});
afterAll(async () => db.end());

describe("a Confirmar tap", () => {
  test("creates the order with no model call and no usage (FR-269)", async () => {
    const id = await summary();
    const r = await say("Confirmar", [], id);
    expect(r.out).toMatchObject({ kind: "done", status: "replied" });
    expect(r.run).toEqual({ status: "replied", model_calls: 0, billed_as: null });
    expect(r.usage).toBe(0);
    const [o, ...rest] = await orders();
    expect(rest).toEqual([]);
    expect(o).toMatchObject({ payment_method: "pix", source: "whatsapp" });
    expect(r.texts).toEqual([`Recebemos seu pedido ${o!.code}!`]);
  });

  test("sends no text when order_received went out (FR-212)", async () => {
    await db`insert into public.automatic_messages (restaurant_id, kind, enabled, body)
             values (${a.restaurantId}, 'order_received', true, 'Pedido {{pedido}}')`;
    const r = await say("Confirmar", [], await summary());
    expect(r.out).toMatchObject({ status: "replied" });
    expect(r.texts).toEqual([]);
    expect(await orders()).toHaveLength(1);
  });

  test("a second tap is silent, and there is one order", async () => {
    const id = await summary();
    await say("Confirmar", [], id);
    const r = await say("Confirmar", [], id);
    expect(r.out).toMatchObject({ status: "silent" });
    expect(r.usage).toBe(0);
    expect(await orders()).toHaveLength(1);
  });

  test("an old button creates no order, also when the model calls place_order (FR-270)", async () => {
    const old = await summary(1);
    await summary(2);
    const r = await say("Confirmar", [{ tools: [{ name: "place_order", input: {} }] }, SUMMARY, { text: "" }], old);
    expect(r.model.requests[0]?.turnContext).toContain('"confirm_tap_failed": "outdated"');
    expect(await orders()).toHaveLength(0);
    expect(r.usage).toBe(1);
    expect(r.run.billed_as).not.toBeNull();
  });

  test("an expired summary creates no order", async () => {
    const id = await summary();
    t += 31 * 60_000;
    const r = await say("Confirmar", [{ text: "Vou mandar o resumo de novo." }], id);
    expect(r.model.requests[0]?.turnContext).toContain('"confirm_tap_failed": "not_confirmed"');
    expect(await orders()).toHaveLength(0);
  });

  test("an item that left the menu creates no order", async () => {
    const id = await summary();
    await db`update public.menu_items set available = false where id = ${a.menuItemId}`;
    const r = await say("Confirmar", [{ text: "Esse item acabou." }], id);
    await db`update public.menu_items set available = true where id = ${a.menuItemId}`;
    expect(r.model.requests[0]?.turnContext).toContain('"confirm_tap_failed": "item_unavailable"');
    expect(await orders()).toHaveLength(0);
  });

  test("a closed restaurant creates no order", async () => {
    const id = await summary();
    await setOpen(false);
    const r = await say("Confirmar", [{ text: "Estamos fechados." }], id);
    await setOpen(true);
    expect(r.model.requests[0]?.turnContext).toContain('"confirm_tap_failed": "closed"');
    expect(await orders()).toHaveLength(0);
  });

  test("a paused conversation: no order and no reply", async () => {
    const id = await summary();
    await db`update public.conversations set ai_mode = 'paused', ai_pause_reason = 'attendant' where id = ${a.conversationId}`;
    const r = await say("Confirmar", [], id);
    expect(r.out).toMatchObject({ status: "paused" });
    expect(r.texts).toEqual([]);
    expect(await orders()).toHaveLength(0);
  });

  test("the cart of another restaurant is never used (NFR-001)", async () => {
    await db`delete from public.ai_carts where restaurant_id = ${b.restaurantId}`;
    const [cart] = await db<{ id: string }[]>`
      insert into public.ai_carts (restaurant_id, conversation_id, fulfillment, payment_method, summary_version, summary_sent_at)
      values (${b.restaurantId}, ${b.conversationId}, 'pickup', 'pix', 1, ${new Date(t)}) returning id`;
    const r = await say(
      "Confirmar",
      [{ text: "Esse botão não vale mais. O que vai querer?" }],
      confirmButtonId(cart!.id, 1),
    );
    expect(r.model.requests[0]?.turnContext).toContain('"confirm_tap_failed": "outdated"');
    expect(await orders()).toHaveLength(0);
    const [after] = await db<{ status: string }[]>`select status from public.ai_carts where id = ${cart!.id}`;
    expect(after?.status).toBe("open");
  });

  test("the cart of another conversation is never used", async () => {
    const [customer] = await db<{ id: string }[]>`
      insert into public.customers (restaurant_id, name, phone)
      values (${a.restaurantId}, 'Outro cliente', '+5511977776666') returning id`;
    const [other] = await db<{ id: string }[]>`
      insert into public.conversations (restaurant_id, customer_id)
      values (${a.restaurantId}, ${customer!.id}) returning id`;
    const [cart] = await db<{ id: string }[]>`
      insert into public.ai_carts (restaurant_id, conversation_id, fulfillment, payment_method, summary_version, summary_sent_at)
      values (${a.restaurantId}, ${other!.id}, 'pickup', 'pix', 1, ${new Date(t)}) returning id`;
    const r = await say("Confirmar", [{ text: "Esse botão não vale mais." }], confirmButtonId(cart!.id, 1));
    expect(r.model.requests[0]?.turnContext).toContain('"confirm_tap_failed": "outdated"');
    expect(await orders()).toHaveLength(0);
  });

  test("an id that does not parse is normal text", async () => {
    await summary();
    const r = await say("Confirmar", [{ text: "Tudo certo?" }], "mt:confirm:x");
    expect(r.model.requests[0]?.turnContext).toContain('"confirm_tap_failed": null');
    expect(r.usage).toBe(1);
  });
});
