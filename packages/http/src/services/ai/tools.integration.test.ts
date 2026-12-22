// covers FR-281, FR-282, FR-275, FR-276, FR-277, FR-265, FR-266, FR-267, FR-268, FR-270, FR-273, FR-274, FR-184, FR-185, FR-186, FR-187, FR-190, FR-195, NFR-001, FR-216, FR-217
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { buttonSet, confirmButtonId, FixedClock } from "@mt/core";
import { type Db, withRestaurantContext } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";

import { toDbContext } from "../../context";
import type { ServiceDeps } from "../../deps";
import { createTestServiceDeps } from "../../testing";
import { systemCtx } from "../whatsapp/connection";
import { type AiToolScope, runAiTool } from "./tools";

let db: Db;
let deps: ServiceDeps;
let a: RestaurantFixture;
let b: RestaurantFixture;
let scope: AiToolScope;
// Tuesday 12:00 in São Paulo. The setup opens every day 00:00-23:59.
const NOW = new Date("2026-10-13T15:00:00Z");

const run = (name: string, input: unknown, s: AiToolScope = scope) =>
  withRestaurantContext(
    db,
    toDbContext(systemCtx(s.restaurantId)),
    (tx) => runAiTool(tx, deps, s, name, input),
    deps.contextOptions,
  );
const json = (c: string) => JSON.parse(c) as Record<string, unknown>;

async function inbound(body: string, at: Date, replyId: string | null = null): Promise<void> {
  await db`insert into public.messages (restaurant_id, conversation_id, direction, body, status, reply_id, created_at)
           values (${a.restaurantId}, ${a.conversationId}, 'in', ${body}, 'delivered', ${replyId}, ${at})`;
}

beforeAll(async () => {
  db = await createTestDb();
  deps = createTestServiceDeps(
    db,
    { clock: new FixedClock(NOW.toISOString()) },
    { dashboardUrl: "https://marmitop.test" },
  );
  a = await seedRestaurant(db, "tools-a");
  b = await seedRestaurant(db, "tools-b");
  // The seed opens Monday only. Open every weekday all day for both restaurants.
  for (const rid of [a.restaurantId, b.restaurantId]) {
    for (let weekday = 0; weekday <= 6; weekday++) {
      await db`insert into public.business_hours (restaurant_id, weekday, enabled, opens_at, closes_at)
               values (${rid}, ${weekday}, true, '00:00', '23:59')
               on conflict (restaurant_id, weekday) do update set enabled = true, opens_at = '00:00', closes_at = '23:59'`;
    }
  }
  await db`update public.restaurant_settings set allow_pickup = true, delivery_fee_cents = 500
           where restaurant_id = ${a.restaurantId}`;
  // The seed inbound message is stamped with the database clock (after NOW). Move it before NOW,
  // or it would count as a reply to every summary sent at NOW.
  await db`update public.messages set created_at = ${new Date(NOW.getTime() - 3_600_000)}
           where conversation_id = ${a.conversationId}`;
});
beforeEach(async () => {
  await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
  // Each test starts with no customer reply after NOW and with the seed customer's saved fields.
  await db`delete from public.messages
           where conversation_id = ${a.conversationId} and direction = 'in' and created_at >= ${NOW}`;
  await db`update public.customers set name = 'Maria', logradouro = 'Rua das Flores', numero = '342',
             complemento = null, bairro = 'Vila Madalena'
           where id = ${a.customerId}`;
  const [r] = await db<{ id: string }[]>`
    insert into public.ai_runs (restaurant_id, conversation_id, trigger_message_id, status)
    values (${a.restaurantId}, ${a.conversationId}, ${a.messageId}, 'running') returning id`;
  scope = { restaurantId: a.restaurantId, conversationId: a.conversationId, customerId: a.customerId, runId: r!.id };
});
afterAll(async () => db.end());

const cartInput = (
  fulfillment: "pickup" | "delivery" | null,
  address: Record<string, string | null> | null = null,
) => ({
  items: [{ menu_item_id: a.menuItemId, size_id: a.menuItemSizeId, quantity: 2, notes: null }],
  fulfillment,
  address: address && { logradouro: null, numero: null, bairro: null, complemento: null, ...address },
  customer_name: null,
  payment_method: "pix" as string | null,
  change: null as { needed: boolean; amount_brl: number | null } | null,
});

describe("search_menu", () => {
  test("lists today's available items with sizes and BRL prices", async () => {
    const r = await run("search_menu", { query: null });
    expect(r.ok).toBe(true);
    const items = json(r.content).items as { menu_item_id: string; sizes: { size_id: string; price: string }[] }[];
    expect(items.some((i) => i.menu_item_id === a.menuItemId)).toBe(true);
  });
  test("an unavailable item is not listed", async () => {
    await db`update public.menu_items set available = false where id = ${a.menuItemId}`;
    const items = json((await run("search_menu", { query: null })).content).items as { menu_item_id: string }[];
    expect(items.some((i) => i.menu_item_id === a.menuItemId)).toBe(false);
    await db`update public.menu_items set available = true where id = ${a.menuItemId}`;
  });
});

describe("update_cart", () => {
  test("returns totals and missing fields; stores no price", async () => {
    await db`update public.customers set logradouro = null, numero = null, bairro = null where id = ${a.customerId}`;
    const r = json((await run("update_cart", cartInput("delivery"))).content);
    expect(r.missing).toEqual(["logradouro", "numero", "bairro"]);
    expect(typeof r.total).toBe("string");
    const [c] = await db<{ items: unknown[]; fulfillment: string }[]>`
      select items, fulfillment from public.ai_carts where conversation_id = ${a.conversationId} and status = 'open'`;
    expect(JSON.stringify(c?.items)).not.toContain("price");
  });
  test("pickup is refused when the setting is off", async () => {
    await db`update public.restaurant_settings set allow_pickup = false where restaurant_id = ${a.restaurantId}`;
    const r = await run("update_cart", cartInput("pickup"));
    expect(r).toMatchObject({ ok: false, errorCode: "pickup_disabled" });
    await db`update public.restaurant_settings set allow_pickup = true where restaurant_id = ${a.restaurantId}`;
  });
  test("an item of another restaurant is item_unavailable", async () => {
    const r = await run("update_cart", {
      ...cartInput("pickup"),
      items: [{ menu_item_id: b.menuItemId, size_id: null, quantity: 1, notes: null }],
    });
    expect(r).toMatchObject({ ok: false, errorCode: "item_unavailable" });
  });
  test("invalid input is rejected before any query", async () => {
    const r = await run("update_cart", { items: "two" });
    expect(r).toMatchObject({ ok: false, errorCode: "invalid_input" });
  });
  test("invalid input names the failing field so the model can correct it", async () => {
    const input = cartInput("pickup");
    const r = await run("update_cart", { ...input, items: [{ ...input.items[0], quantity: 51 }] });
    expect(r).toMatchObject({ ok: false, errorCode: "invalid_input" });
    expect(r.content).toContain("items.0.quantity");
    expect(r.content).not.toContain("51");
  });
  test("an enum error lists the allowed values and never echoes the rejected one", async () => {
    const r = await run("update_cart", { ...cartInput("pickup"), fulfillment: "drone" });
    expect(r).toMatchObject({ ok: false, errorCode: "invalid_input" });
    expect(r.content).toContain("fulfillment: Expected one of pickup | delivery");
    expect(r.content).not.toContain("drone");
  });
});

describe("summary and place_order", () => {
  test("summary needs a complete cart", async () => {
    await db`update public.customers set logradouro = null, numero = null, bairro = null where id = ${a.customerId}`;
    await run("update_cart", cartInput("delivery"));
    expect(await run("send_order_summary", {})).toMatchObject({ ok: false, errorCode: "cart_incomplete" });
  });

  test("full path: summary, customer reply, order", async () => {
    await run("update_cart", cartInput("delivery", { logradouro: "Rua das Flores", numero: "120", bairro: "Centro" }));
    expect((await run("send_order_summary", {})).ok).toBe(true);
    const [s] = await db<{ body: string; ai_run_id: string }[]>`
      select body, ai_run_id from public.messages where conversation_id = ${a.conversationId} and direction = 'out'
      order by created_at desc limit 1`;
    expect(s?.body).toContain("Posso confirmar o pedido?");
    expect(s?.ai_run_id).toBe(scope.runId);

    expect(await run("place_order", {})).toMatchObject({ ok: false, errorCode: "not_confirmed" });
    await inbound("sim", new Date(NOW.getTime() + 1000));

    const placed = await run("place_order", {});
    expect(placed.ok).toBe(true);
    const code = json(placed.content).code as string;
    const [o] = await db<{ source: string; payment_method: string | null; ai_run_id: string; logradouro: string }[]>`
      select source, payment_method, ai_run_id, logradouro from public.orders where restaurant_id = ${a.restaurantId} and code = ${code}`;
    expect(o).toEqual({
      source: "whatsapp",
      payment_method: "pix",
      ai_run_id: scope.runId,
      logradouro: "Rua das Flores",
    });

    const again = await run("place_order", {});
    expect(json(again.content).code).toBe(code);
  });

  test("a cart changed after the summary is not confirmed", async () => {
    await run("update_cart", cartInput("pickup"));
    await run("send_order_summary", {});
    await inbound("sim", new Date(NOW.getTime() + 1000));
    await run("update_cart", {
      ...cartInput("pickup"),
      items: [{ menu_item_id: a.menuItemId, size_id: a.menuItemSizeId, quantity: 3, notes: null }],
    });
    expect(await run("place_order", {})).toMatchObject({ ok: false, errorCode: "not_confirmed" });
  });
});

describe("cart lifetime (database clock)", () => {
  test("a placed cart older than 30 minutes does not answer a new place_order", async () => {
    await db`insert into public.ai_carts (restaurant_id, conversation_id, status, fulfillment, order_id, updated_at)
             values (${a.restaurantId}, ${a.conversationId}, 'placed', 'pickup', ${a.orderId}, now() - interval '31 minutes')`;
    const r = await run("place_order", {});
    expect(r).toMatchObject({ ok: false, errorCode: "not_confirmed" });
  });

  test("a placed cart within 30 minutes answers with its order", async () => {
    await db`insert into public.ai_carts (restaurant_id, conversation_id, status, fulfillment, order_id, updated_at)
             values (${a.restaurantId}, ${a.conversationId}, 'placed', 'pickup', ${a.orderId}, now() - interval '29 minutes')`;
    const r = await run("place_order", {});
    expect(r.ok).toBe(true);
    expect(json(r.content).code).toBe("ORD-001");
  });

  test("an open cart older than 6 hours is abandoned and update_cart starts a fresh cart", async () => {
    const [old] = await db<{ id: string }[]>`
      insert into public.ai_carts (restaurant_id, conversation_id, status, fulfillment, logradouro, bairro, version, updated_at)
      values (${a.restaurantId}, ${a.conversationId}, 'open', 'delivery', 'Rua Velha', 'Centro', 4, now() - interval '6 hours 1 minute')
      returning id`;
    const r = await run("update_cart", cartInput("pickup"));
    expect(r.ok).toBe(true);
    expect(json(r.content).address).toEqual({ logradouro: null, numero: null, bairro: null, complemento: null });
    const rows = await db<{ id: string; status: string; logradouro: string | null }[]>`
      select id, status, logradouro from public.ai_carts where conversation_id = ${a.conversationId} order by created_at`;
    expect(rows.find((c) => c.id === old!.id)?.status).toBe("abandoned");
    const open = rows.filter((c) => c.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0]?.id).not.toBe(old!.id);
    expect(open[0]?.logradouro).toBeNull();
  });
});

describe("saved address (FR-217)", () => {
  const address = async (input: unknown) => {
    const r = await run("update_cart", input);
    expect(r.ok).toBe(true);
    return json(r.content) as { address: Record<string, string | null>; missing: string[] };
  };

  test("a delivery cart with no address takes the saved address", async () => {
    const r = await address(cartInput("delivery"));
    expect(r.address).toEqual({
      logradouro: "Rua das Flores",
      numero: "342",
      bairro: "Vila Madalena",
      complemento: null,
    });
    expect(r.missing).toEqual([]);
  });

  test("an address in the input wins over the saved one", async () => {
    const r = await address(cartInput("delivery", { logradouro: "Rua Nova", numero: "9", bairro: "Centro" }));
    expect(r.address).toMatchObject({ logradouro: "Rua Nova", numero: "9", bairro: "Centro" });
  });

  test("a later address replaces the saved one in the cart", async () => {
    await address(cartInput("delivery"));
    const r = await address(cartInput("delivery", { logradouro: "Rua Nova", numero: "9", bairro: "Centro" }));
    expect(r.address).toMatchObject({ logradouro: "Rua Nova", numero: "9", bairro: "Centro", complemento: null });
  });

  test("a pickup cart takes no address", async () => {
    const r = await address(cartInput("pickup"));
    expect(r.address).toEqual({ logradouro: null, numero: null, bairro: null, complemento: null });
  });

  test("a customer with no saved address still has the address missing", async () => {
    await db`update public.customers set logradouro = null, numero = null, bairro = null where id = ${a.customerId}`;
    const r = await address(cartInput("delivery"));
    expect(r.missing).toEqual(["logradouro", "numero", "bairro"]);
  });
});

describe("customer back-fill (FR-187)", () => {
  type Customer = {
    name: string;
    phone: string;
    logradouro: string | null;
    numero: string | null;
    complemento: string | null;
    bairro: string | null;
  };
  const customer = async () =>
    (
      await db<Customer[]>`
      select name, phone, logradouro, numero, complemento, bairro from public.customers where id = ${a.customerId}`
    )[0]!;

  async function placeWith(input: ReturnType<typeof cartInput>, customerName: string | null): Promise<string> {
    await run("update_cart", { ...input, customer_name: customerName });
    expect((await run("send_order_summary", {})).ok).toBe(true);
    await inbound("sim", new Date(NOW.getTime() + 1000));
    const placed = await run("place_order", {});
    expect(placed.ok).toBe(true);
    return json(placed.content).code as string;
  }

  test("a name equal to the phone is filled before the order, so order_received greets by name", async () => {
    await db`update public.customers set name = phone where id = ${a.customerId}`;
    await db`insert into public.automatic_messages (restaurant_id, kind, enabled, body)
             values (${a.restaurantId}, 'order_received', true, 'Oi {{nome}}, recebemos o pedido {{pedido}}.')
             on conflict (restaurant_id, kind) do update set enabled = true, body = excluded.body`;
    const { phone } = await customer();
    const code = await placeWith(cartInput("pickup"), "João");
    expect((await customer()).name).toBe("João");
    const [m] = await db<{ body: string }[]>`
      select m.body from public.messages m join public.orders o on o.id = m.order_id
      where o.restaurant_id = ${a.restaurantId} and o.code = ${code} and m.automatic_kind = 'order_received'`;
    expect(m?.body).toContain("João");
    expect(m?.body).not.toContain(phone);
    await db`update public.automatic_messages set enabled = false where restaurant_id = ${a.restaurantId} and kind = 'order_received'`;
  });

  test("update_cart saves a new customer's name at once, before any order (FR-216)", async () => {
    await db`update public.customers set name = phone where id = ${a.customerId}`;
    await run("update_cart", { ...cartInput("pickup"), customer_name: "Ana" });
    expect((await customer()).name).toBe("Ana");
  });

  test("update_cart never replaces a saved name (FR-216)", async () => {
    await run("update_cart", { ...cartInput("pickup"), customer_name: "Bia" });
    expect((await customer()).name).toBe("Maria");
  });

  test("a saved name is kept", async () => {
    await placeWith(cartInput("pickup"), "João");
    expect((await customer()).name).toBe("Maria");
  });

  test("a saved address is kept, and never mixed with another street", async () => {
    await placeWith(
      cartInput("delivery", { logradouro: "Rua Nova", numero: "9", bairro: "Centro", complemento: "ap 2" }),
      null,
    );
    expect(await customer()).toMatchObject({
      logradouro: "Rua das Flores",
      numero: "342",
      complemento: null,
      bairro: "Vila Madalena",
    });
  });

  test("a pickup order leaves saved numero and complemento alone", async () => {
    await db`update public.customers set logradouro = null, numero = '10', complemento = 'casa 3' where id = ${a.customerId}`;
    await placeWith(cartInput("pickup"), null);
    expect(await customer()).toMatchObject({ logradouro: null, numero: "10", complemento: "casa 3" });
  });

  test("the same street fills the saved numero and complemento", async () => {
    await db`update public.customers set numero = null where id = ${a.customerId}`;
    await placeWith(cartInput("delivery", { numero: "9", complemento: "ap 2" }), null);
    expect(await customer()).toMatchObject({ logradouro: "Rua das Flores", numero: "9", complemento: "ap 2" });
  });
});

describe("handoff_to_human", () => {
  test("pauses the conversation with reason and note", async () => {
    await run("handoff_to_human", { reason: "complaint", note: "Cliente reclamou do atraso." });
    const [c] = await db<{ ai_mode: string; ai_pause_reason: string; ai_pause_note: string }[]>`
      select ai_mode, ai_pause_reason, ai_pause_note from public.conversations where id = ${a.conversationId}`;
    expect(c).toEqual({
      ai_mode: "paused",
      ai_pause_reason: "complaint",
      ai_pause_note: "Cliente reclamou do atraso.",
    });
    await db`update public.conversations set ai_mode = 'auto', ai_pause_reason = null, ai_pause_note = null where id = ${a.conversationId}`;
  });
});

describe("tenant isolation", () => {
  test("a scope of restaurant B never reads restaurant A's menu", async () => {
    const [r] = await db<{ id: string }[]>`
      insert into public.ai_runs (restaurant_id, conversation_id, trigger_message_id, status)
      values (${b.restaurantId}, ${b.conversationId}, ${b.messageId}, 'running') returning id`;
    const sb = {
      restaurantId: b.restaurantId,
      conversationId: b.conversationId,
      customerId: b.customerId,
      runId: r!.id,
    };
    const items = json((await run("search_menu", { query: null }, sb)).content).items as { menu_item_id: string }[];
    expect(items.some((i) => i.menu_item_id === a.menuItemId)).toBe(false);
  });
});

describe("tenant isolation: summary, order, handoff", () => {
  // Restaurant A has a confirmed cart: a summary and a customer "sim" after it. A's own scope could
  // place the order now. Restaurant B must not read or change any of it.
  async function confirmedCartOfA(): Promise<void> {
    await run("update_cart", cartInput("pickup"));
    expect((await run("send_order_summary", {})).ok).toBe(true);
    await inbound("sim", new Date(NOW.getTime() + 1000));
  }
  async function stateOfA() {
    const [cart] = await db<{ status: string; version: number; summary_message_id: string | null }[]>`
      select status, version, summary_message_id from public.ai_carts
      where restaurant_id = ${a.restaurantId} and conversation_id = ${a.conversationId}`;
    const [conv] = await db<{ ai_mode: string; ai_pause_reason: string | null }[]>`
      select ai_mode, ai_pause_reason from public.conversations where id = ${a.conversationId}`;
    const [counts] = await db<{ orders: number; out: number }[]>`
      select (select count(*)::int from public.orders where restaurant_id = ${a.restaurantId}) as orders,
             (select count(*)::int from public.messages where conversation_id = ${a.conversationId} and direction = 'out') as out`;
    return { cart, conv, counts };
  }
  async function runOfB(): Promise<string> {
    // The fixture gives B a placed cart; remove it so B has no cart of its own.
    await db`delete from public.ai_carts where restaurant_id = ${b.restaurantId}`;
    const [r] = await db<{ id: string }[]>`
      insert into public.ai_runs (restaurant_id, conversation_id, trigger_message_id, status)
      values (${b.restaurantId}, ${b.conversationId}, ${b.messageId}, 'running') returning id`;
    return r!.id;
  }
  // A tool that fails on a database error (a foreign key, RLS) also leaves A unchanged.
  const attempt = (p: Promise<unknown>) => p.catch((e: unknown) => ({ threw: e instanceof Error }));
  /** Runs a tool in restaurant `contextRid`'s RLS context with any scope. */
  const runIn = (contextRid: string, s: AiToolScope, name: string, input: unknown) =>
    withRestaurantContext(
      db,
      toDbContext(systemCtx(contextRid)),
      (tx) => runAiTool(tx, deps, s, name, input),
      deps.contextOptions,
    );

  test("B's own scope never sees A's cart, conversation, or orders", async () => {
    await confirmedCartOfA();
    const before = await stateOfA();
    const sb = {
      restaurantId: b.restaurantId,
      conversationId: b.conversationId,
      customerId: b.customerId,
      runId: await runOfB(),
    };
    expect(await run("send_order_summary", {}, sb)).toMatchObject({ ok: false, errorCode: "cart_incomplete" });
    expect(await run("place_order", {}, sb)).toMatchObject({ ok: false, errorCode: "not_confirmed" });
    expect((await run("handoff_to_human", { reason: "complaint", note: "b" }, sb)).ok).toBe(true);
    expect(await stateOfA()).toEqual(before);
    await db`update public.conversations set ai_mode = 'auto', ai_pause_reason = null, ai_pause_note = null where id = ${b.conversationId}`;
  });

  test("a B scope that names A's conversation and customer changes nothing in A", async () => {
    await confirmedCartOfA();
    const before = await stateOfA();
    const forged = {
      restaurantId: b.restaurantId,
      conversationId: a.conversationId,
      customerId: a.customerId,
      runId: await runOfB(),
    };
    // A summary or an order would need A's cart, which B's scope cannot load. The handoff matches no row.
    expect(await attempt(run("send_order_summary", {}, forged))).not.toMatchObject({ ok: true });
    expect(await attempt(run("place_order", {}, forged))).not.toMatchObject({ ok: true });
    await attempt(run("handoff_to_human", { reason: "complaint", note: "b" }, forged));
    expect(await stateOfA()).toEqual(before);
  });

  test("B's RLS context blocks a scope that names restaurant A", async () => {
    await confirmedCartOfA();
    const before = await stateOfA();
    const scopeOfA = { ...scope };
    for (const [name, input] of [
      ["send_order_summary", {}],
      ["place_order", {}],
      ["handoff_to_human", { reason: "complaint", note: "b" }],
    ] as const) {
      await attempt(runIn(b.restaurantId, scopeOfA, name, input));
    }
    expect(await stateOfA()).toEqual(before);
    // Positive control: in A's own context the same cart places an order.
    expect((await run("place_order", {})).ok).toBe(true);
  });
});

describe("unknown tool", () => {
  test("returns unknown_tool", async () => {
    expect(await run("drop_tables", {})).toMatchObject({ ok: false, errorCode: "unknown_tool" });
  });
});

describe("payment (FR-273, FR-274)", () => {
  const pay = (
    payment_method: string | null,
    change: { needed: boolean; amount_brl: number | null } | null = null,
    fulfillment: "pickup" | "delivery" = "pickup",
  ) => run("update_cart", { ...cartInput(fulfillment), payment_method, change });
  /** "R$ 44,00" → 4400 */
  const cents = (brl: unknown) => Number(String(brl).replace(/\D/g, ""));
  const cartRow = async () =>
    (
      await db<
        { payment_method: string | null; change_answered: boolean; change_for_cents: number | null; version: number }[]
      >`
      select payment_method, change_answered, change_for_cents, version from public.ai_carts
      where conversation_id = ${a.conversationId} and status = 'open'`
    )[0];
  async function order() {
    expect((await run("send_order_summary", {})).ok).toBe(true);
    await inbound("sim", new Date(NOW.getTime() + 1000));
    const placed = await run("place_order", {});
    expect(placed.ok).toBe(true);
    const [o] = await db<{ payment_method: string; change_for_cents: number | null }[]>`
      select payment_method, change_for_cents from public.orders
      where restaurant_id = ${a.restaurantId} and code = ${json(placed.content).code as string}`;
    return o;
  }

  test("a cart with no method is not complete", async () => {
    expect(json((await pay(null)).content).missing).toEqual(["payment_method"]);
    expect(await run("send_order_summary", {})).toMatchObject({ ok: false, errorCode: "cart_incomplete" });
  });
  test.each(["pix", "cartao_credito", "cartao_debito"])("%s reaches the order", async (method) => {
    expect(json((await pay(method)).content).missing).toEqual([]);
    expect(await order()).toEqual({ payment_method: method, change_for_cents: null });
  });
  test("cash asks for change; 1000 reais is 100,000 cents", async () => {
    expect(json((await pay("dinheiro")).content).missing).toEqual(["change"]);
    const r = json((await pay(null, { needed: true, amount_brl: 1000 })).content);
    expect(r).toMatchObject({ payment_method: "dinheiro", missing: [] });
    expect(await cartRow()).toMatchObject({ change_answered: true, change_for_cents: 100_000 });
    expect(await order()).toEqual({ payment_method: "dinheiro", change_for_cents: 100_000 });
  });
  test("cash without change", async () => {
    expect(json((await pay("dinheiro", { needed: false, amount_brl: null })).content).missing).toEqual([]);
    expect(await order()).toEqual({ payment_method: "dinheiro", change_for_cents: null });
  });
  test("bad change answers are refused and record nothing", async () => {
    expect(await pay("pix", { needed: true, amount_brl: 100 })).toMatchObject({ errorCode: "change_not_cash" });
    expect(await pay("dinheiro", { needed: true, amount_brl: null })).toMatchObject({
      errorCode: "change_amount_required",
    });
    const total = json((await pay("dinheiro")).content).total as string;
    const before = await cartRow();
    const low = await pay(null, { needed: true, amount_brl: cents(total) / 100 - 0.01 });
    expect(low).toMatchObject({ ok: false, errorCode: "change_too_low" });
    expect(low.content).toContain(total);
    expect(await cartRow()).toEqual(before);
    expect((await pay(null, { needed: true, amount_brl: cents(total) / 100 })).ok).toBe(true);
  });
  test("a higher total clears the change", async () => {
    const total = cents(json((await pay("dinheiro")).content).total);
    await pay(null, { needed: true, amount_brl: total / 100 });
    const more = { ...cartInput("pickup"), payment_method: null };
    more.items[0]!.quantity = 5;
    expect(json((await run("update_cart", more)).content).missing).toEqual(["change"]);
    expect(await cartRow()).toMatchObject({ change_answered: false, change_for_cents: null });
  });
  test("a menu price change clears the change in the summary and in place_order", async () => {
    const [size] = await db<{ price_cents: number }[]>`
      select price_cents from public.menu_item_sizes where id = ${a.menuItemSizeId}`;
    const setPrice = (p: number) =>
      db`update public.menu_item_sizes set price_cents = ${p} where id = ${a.menuItemSizeId}`;
    try {
      const total = cents(json((await pay("dinheiro")).content).total);
      await pay(null, { needed: true, amount_brl: total / 100 });
      await setPrice(size!.price_cents * 3);
      expect(await run("send_order_summary", {})).toMatchObject({ ok: false, errorCode: "cart_incomplete" });
      expect(await cartRow()).toMatchObject({ change_answered: false });

      await setPrice(size!.price_cents);
      await pay(null, { needed: true, amount_brl: total / 100 });
      expect((await run("send_order_summary", {})).ok).toBe(true);
      await inbound("sim", new Date(NOW.getTime() + 1000));
      await setPrice(size!.price_cents * 3);
      const placed = await run("place_order", {});
      expect(placed).toMatchObject({ ok: false, errorCode: "cart_incomplete" });
      expect(json(placed.content).missing).toEqual(["change"]);
    } finally {
      await setPrice(size!.price_cents);
    }
  });
  test("a summary sent before this release cannot become an order without a method", async () => {
    await pay("pix");
    expect((await run("send_order_summary", {})).ok).toBe(true);
    await db`update public.ai_carts set payment_method = null where conversation_id = ${a.conversationId}`;
    await inbound("sim", new Date(NOW.getTime() + 1000));
    expect(await run("place_order", {})).toMatchObject({ ok: false, errorCode: "cart_incomplete" });
  });
  test("a second order asks for the payment again", async () => {
    await pay("pix");
    await order();
    expect(json((await pay(null)).content).missing).toEqual(["payment_method"]);
  });
});

describe("reply_with_buttons (FR-265..FR-267)", () => {
  const reply = (buttons: string, s: AiToolScope = scope) =>
    run("reply_with_buttons", { text: "Escolha uma opção:", buttons }, s);
  const sent = () => db<{ body: string; interactive: unknown }[]>`
    select body, interactive from public.messages where ai_run_id = ${scope.runId} order by created_at`;
  const fill = (fulfillment: "pickup" | null, payment_method: string | null) =>
    run("update_cart", { ...cartInput(fulfillment), payment_method });

  test("fulfillment sends the two buttons and silences the turn", async () => {
    await fill(null, null);
    expect(await reply("fulfillment")).toMatchObject({ ok: true, silencesReply: true });
    expect([...(await sent())]).toEqual([{ body: "Escolha uma opção:", interactive: buttonSet("fulfillment") }]);
  });
  test("payment sends the list; change sends Sem troco", async () => {
    await fill("pickup", null);
    expect((await reply("payment")).ok).toBe(true);
    expect((await sent())[0]?.interactive).toEqual(buttonSet("payment"));
    await db`delete from public.messages where ai_run_id = ${scope.runId}`;
    await fill(null, "dinheiro");
    expect((await reply("change")).ok).toBe(true);
    expect((await sent())[0]?.interactive).toEqual(buttonSet("change"));
  });
  test("menu sends the public menu link", async () => {
    await db`update public.restaurants set phone = '+5511999990000' where id = ${a.restaurantId}`;
    const [r] = await db<
      { public_id: string }[]
    >`select public_id from public.restaurants where id = ${a.restaurantId}`;
    expect((await reply("menu")).ok).toBe(true);
    expect((await sent())[0]?.interactive).toEqual({
      kind: "link",
      link: { title: "Ver cardápio", url: `https://marmitop.test/m/${r!.public_id}` },
    });
  });
  test("no phone or no dashboard URL: menu_link_unavailable", async () => {
    await db`update public.restaurants set phone = null where id = ${a.restaurantId}`;
    expect(await reply("menu")).toMatchObject({ ok: false, errorCode: "menu_link_unavailable" });
    await db`update public.restaurants set phone = '+5511999990000' where id = ${a.restaurantId}`;
    const plain = createTestServiceDeps(db, { clock: new FixedClock(NOW.toISOString()) });
    const r = await withRestaurantContext(
      db,
      toDbContext(systemCtx(a.restaurantId)),
      (tx) => runAiTool(tx, plain, scope, "reply_with_buttons", { text: "x", buttons: "menu" }),
      plain.contextOptions,
    );
    expect(r).toMatchObject({ ok: false, errorCode: "menu_link_unavailable" });
  });
  test("not_needed: an empty cart, or a value that is already set", async () => {
    for (const set of ["fulfillment", "payment", "change"])
      expect(await reply(set)).toMatchObject({ ok: false, errorCode: "not_needed" });
    await fill("pickup", "pix");
    for (const set of ["fulfillment", "payment", "change"])
      expect(await reply(set)).toMatchObject({ ok: false, errorCode: "not_needed" });
    await run("update_cart", {
      ...cartInput(null),
      payment_method: "dinheiro",
      change: { needed: false, amount_brl: null },
    });
    expect(await reply("change")).toMatchObject({ ok: false, errorCode: "not_needed" });
    expect(await sent()).toHaveLength(0);
  });
  test("pickup off: pickup_disabled", async () => {
    await fill(null, null);
    await db`update public.restaurant_settings set allow_pickup = false where restaurant_id = ${a.restaurantId}`;
    expect(await reply("fulfillment")).toMatchObject({ ok: false, errorCode: "pickup_disabled" });
    await db`update public.restaurant_settings set allow_pickup = true where restaurant_id = ${a.restaurantId}`;
  });
  test("one AI message per run, and none after a failed tool", async () => {
    await fill(null, null);
    expect(await reply("fulfillment", { ...scope, previousToolFailed: true })).toMatchObject({
      errorCode: "previous_tool_failed",
    });
    expect((await reply("fulfillment")).ok).toBe(true);
    expect(await reply("fulfillment")).toMatchObject({ ok: false, errorCode: "already_replied" });
  });
  test("a person paused the conversation: paused", async () => {
    await fill(null, null);
    await db`update public.conversations set ai_mode = 'paused', ai_pause_reason = 'manual' where id = ${a.conversationId}`;
    expect(await reply("fulfillment")).toMatchObject({ ok: false, errorCode: "paused" });
    await db`update public.conversations set ai_mode = 'auto', ai_pause_reason = null where id = ${a.conversationId}`;
  });
  test("the text has 1 to 1,000 characters", async () => {
    for (const text of ["", "x".repeat(1001)])
      expect(await run("reply_with_buttons", { text, buttons: "menu" })).toMatchObject({ errorCode: "invalid_input" });
  });
});

describe("summary buttons and stale taps (FR-268, FR-270)", () => {
  const openCart = async () =>
    (
      await db<{ id: string; version: number; summary_version: number | null }[]>`
      select id, version, summary_version from public.ai_carts
      where conversation_id = ${a.conversationId} and status = 'open'`
    )[0]!;
  const summary = async () =>
    (
      await db<{ interactive: { buttons: { id: string; title: string }[] } | null }[]>`
      select interactive from public.messages where ai_run_id = ${scope.runId} order by created_at desc, id desc limit 1`
    )[0]!;
  const later = new Date(NOW.getTime() + 1000);

  test("the summary carries Confirmar with the cart id and summary version", async () => {
    await run("update_cart", cartInput("pickup"));
    expect((await run("send_order_summary", {})).ok).toBe(true);
    const cart = await openCart();
    expect(cart.summary_version).toBe(cart.version);
    expect((await summary()).interactive?.buttons).toEqual([
      { id: confirmButtonId(cart.id, cart.version), title: "Confirmar" },
      { id: "mt:edit", title: "Alterar" },
      { id: "mt:attendant", title: "Atendente" },
    ]);
  });
  test("a long summary goes out as text", async () => {
    const line = { menu_item_id: a.menuItemId, size_id: a.menuItemSizeId, quantity: 1, notes: "x".repeat(140) };
    await run("update_cart", { ...cartInput("pickup"), items: Array.from({ length: 8 }, () => line) });
    expect((await run("send_order_summary", {})).ok).toBe(true);
    expect((await summary()).interactive).toBeNull();
  });
  test("an old Confirmar does not confirm a new summary; the current one does", async () => {
    await run("update_cart", cartInput("pickup"));
    await run("send_order_summary", {});
    const old = await openCart();
    const more = cartInput("pickup");
    more.items[0]!.quantity = 3;
    await run("update_cart", more);
    await run("send_order_summary", {});
    await inbound("Confirmar", later, confirmButtonId(old.id, old.version));
    expect(await run("place_order", {})).toMatchObject({ ok: false, errorCode: "not_confirmed" });
    const now = await openCart();
    await inbound("Confirmar", later, confirmButtonId(now.id, now.version));
    expect((await run("place_order", {})).ok).toBe(true);
  });
});

describe("name and address (ADR-049)", () => {
  const unnamed = () => db`update public.customers set name = phone where id = ${a.customerId}`;
  const savedName = async () =>
    (await db<{ name: string }[]>`select name from public.customers where id = ${a.customerId}`)[0]!.name;

  test("the first order needs a name, and saves it (FR-275)", async () => {
    await unnamed();
    expect(json((await run("update_cart", cartInput("pickup"))).content).missing).toEqual(["customer_name"]);
    expect(await run("send_order_summary", {})).toMatchObject({ ok: false, errorCode: "cart_incomplete" });
    const phone = await run("update_cart", { ...cartInput("pickup"), customer_name: "+5511988887777" });
    expect(json(phone.content).missing).toEqual(["customer_name"]);
    const named = await run("update_cart", { ...cartInput("pickup"), customer_name: "Ana" });
    expect(json(named.content).missing).toEqual([]);
    expect(await savedName()).toBe("Ana");
  });

  test("a saved name is enough, and it stays", async () => {
    expect(json((await run("update_cart", cartInput("pickup"))).content).missing).toEqual([]);
    await run("update_cart", { ...cartInput("pickup"), customer_name: "Outra" });
    expect(await savedName()).toBe("Maria");
  });

  test("a saved address with no number asks only for the number (FR-276)", async () => {
    await db`update public.customers set numero = null where id = ${a.customerId}`;
    expect(json((await run("update_cart", cartInput("delivery"))).content).missing).toEqual(["numero"]);
    const r = json((await run("update_cart", cartInput("delivery", { numero: "7" }))).content);
    expect(r).toMatchObject({ missing: [], address: { logradouro: "Rua das Flores", numero: "7" } });
  });

  test("the form is stored for Entrega only (FR-277)", async () => {
    const send = () => run("reply_with_buttons", { text: "Qual é o endereço?", buttons: "address" });
    await run("update_cart", cartInput("pickup"));
    expect(await send()).toMatchObject({ ok: false, errorCode: "not_needed" });
    await run("update_cart", cartInput("delivery"));
    expect((await send()).ok).toBe(true);
    const [m] = await db<{ interactive: unknown }[]>`
      select interactive from public.messages where ai_run_id = ${scope.runId}`;
    expect(m!.interactive).toEqual(buttonSet("address"));
  });
});

describe("delivery fee by neighborhood (ADR-050)", () => {
  const setFees = (fees: { neighborhood: string; fee_cents: number }[]) =>
    db`update public.restaurant_settings set delivery_fees = ${JSON.stringify(fees)}::text::jsonb
       where restaurant_id = ${a.restaurantId}`;
  // `await` runs the query: postgres.js starts one only when something waits for it.
  beforeEach(async () => {
    await setFees([{ neighborhood: "Jardim América", fee_cents: 1200 }]);
  });
  afterAll(async () => {
    await setFees([]);
  });
  const elsewhere = (bairro: string | null) => ({ logradouro: "Rua Nova", numero: "9", bairro });
  const cents = (brl: unknown) => Number(String(brl).replace(/\D/g, ""));

  test("no fee and no total until the neighborhood is known (FR-282)", async () => {
    const unknown = json((await run("update_cart", cartInput("delivery", elsewhere(null)))).content);
    expect(unknown).toMatchObject({ delivery_fee: null, total: null, missing: ["bairro"] });
    const known = json((await run("update_cart", cartInput("delivery", elsewhere("jardim america")))).content);
    expect(cents(known.delivery_fee)).toBe(1200);
    expect(cents(known.total)).toBe(cents(known.subtotal) + 1200);
  });

  test("another neighborhood takes the fixed fee, and Retirada none", async () => {
    const other = json((await run("update_cart", cartInput("delivery", elsewhere("Sul")))).content);
    expect(cents(other.delivery_fee)).toBe(500);
    const pickup = json((await run("update_cart", cartInput("pickup"))).content);
    expect(pickup).toMatchObject({ delivery_fee: null, total: pickup.subtotal });
  });

  test("change is checked against the total with the fee of the neighborhood", async () => {
    const input = cartInput("delivery", elsewhere("Jardim América"));
    const quoted = cents(json((await run("update_cart", input)).content).total);
    const cash = (amount: number) => ({
      ...input,
      payment_method: "dinheiro",
      change: { needed: true, amount_brl: amount / 100 },
    });
    expect(await run("update_cart", cash(quoted - 1))).toMatchObject({ ok: false, errorCode: "change_too_low" });
    expect((await run("update_cart", cash(quoted))).ok).toBe(true);
  });

  test("the summary and the order have the same fee (FR-281)", async () => {
    await run("update_cart", cartInput("delivery", elsewhere("JARDIM AMÉRICA")));
    expect((await run("send_order_summary", {})).ok).toBe(true);
    const [summary] = await db<{ body: string }[]>`
      select body from public.messages where ai_run_id = ${scope.runId} order by created_at desc limit 1`;
    expect(summary?.body.replace(/\s/g, " ")).toContain("Taxa de entrega — R$ 12,00");
    await inbound("sim", new Date(NOW.getTime() + 1000));
    const placed = json((await run("place_order", {})).content);
    const [order] = await db<{ delivery_fee_cents: number }[]>`
      select delivery_fee_cents from public.orders where restaurant_id = ${a.restaurantId} and code = ${placed.code as string}`;
    expect(order?.delivery_fee_cents).toBe(1200);
  });
});
