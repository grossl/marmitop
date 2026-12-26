// covers FR-285, FR-286, FR-287, FR-288, FR-289, FR-290, FR-291, FR-292, FR-293, FR-294, NFR-001
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  ADDRESS_DETAILS_REPLY_ID,
  type AddressDetails,
  AppError,
  type GatewayMessage,
  mapsUrl,
  ScriptedAssistantModel,
  type ScriptedStep,
} from "@mt/core";
import { type Db, withRestaurantContext } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";

import { toDbContext } from "../../context";
import type { ServiceDeps } from "../../deps";
import { createTestServiceDeps, userCtx } from "../../testing";
import { getSettings, saveOrderPreferences } from "../admin/settings";
import { issueInvoice } from "../invoices/issue";
import { getCustomer, updateCustomer } from "../messaging/customers";
import { changeOrderStatus } from "../orders/change-status";
import { createOrder } from "../orders/create-order";
import { getOrder } from "../orders/list-orders";
import { setOrderDeliveryFee } from "../orders/payment";
import { systemCtx } from "../whatsapp/connection";
import { applyGatewayMessage } from "../whatsapp/gateway-events";
import { runAiTurn } from "./turn";

let db: Db;
let deps: ServiceDeps;
let a: RestaurantFixture;
let phone: string;
let t = Date.parse("2026-10-13T15:00:00Z");
const PIN = { latitude: -23.5505, longitude: -46.6333 };
const OTHER = { latitude: -23.6, longitude: -46.7 };
const DETAILS: AddressDetails = { numero: "342", complemento: "apto 12" };

async function receive(m: Partial<GatewayMessage>): Promise<string> {
  t += 1000;
  const message: GatewayMessage = {
    externalId: `loc-${crypto.randomUUID()}`,
    conversationExternalId: null,
    direction: "in",
    body: "oi",
    contentType: "text",
    replyId: null,
    status: "delivered",
    contactAddress: phone,
    createdAt: new Date(t),
    ...m,
  };
  const r = await withRestaurantContext(
    db,
    toDbContext(systemCtx(a.restaurantId)),
    (tx) => applyGatewayMessage(tx, deps, a.restaurantId, message),
    deps.contextOptions,
  );
  if (r.action !== "ingested") throw new Error(r.action);
  return r.messageId;
}
const sendPin = (p = PIN) => receive({ body: `📍 Localização\n${mapsUrl(p)}`, contentType: "location", location: p });
const sendDetails = (d = DETAILS) =>
  receive({ body: "form", contentType: "form", replyId: ADDRESS_DETAILS_REPLY_ID, addressDetails: d });
async function turn(triggerMessageId: string, steps: ScriptedStep[]) {
  t += 1000;
  const r = await runAiTurn(deps, new ScriptedAssistantModel(steps), {
    v: 1,
    restaurantId: a.restaurantId,
    conversationId: a.conversationId,
    triggerMessageId,
    enqueuedAt: new Date(t).toISOString(),
  });
  if (r.kind !== "done") throw new Error(r.kind);
  const [run] = await db<{ tool_calls: { name: string; ok: boolean; error_code: string | null }[] }[]>`
    select tool_calls from public.ai_runs where id = ${r.runId}`;
  return run!.tool_calls;
}
const tool = (name: string, input: unknown = {}): ScriptedStep => ({ tools: [{ name, input }] });
const update = (over: Record<string, unknown> = {}) =>
  tool("update_cart", {
    items: null,
    fulfillment: null,
    address: null,
    address_confirmed: null,
    customer_name: null,
    payment_method: null,
    change: null,
    ...over,
  });
const order = () =>
  update({
    items: [{ menu_item_id: a.menuItemId, size_id: a.menuItemSizeId, quantity: 1, notes: null }],
    fulfillment: "delivery",
    customer_name: "Ana",
    payment_method: "pix",
  });
const ask = [tool("send_address_confirmation"), { text: "" }];
const cart = async () =>
  (
    await db<Record<string, unknown>[]>`
      select * from public.ai_carts where conversation_id = ${a.conversationId}
      order by (status = 'open') desc, updated_at desc limit 1`
  )[0]!;
const confirmed = async () => {
  const c = await cart();
  return c.address_confirmed_key !== null && c.address_confirmed_key === c.address_asked_key;
};
const button = async (title: string): Promise<Partial<GatewayMessage>> => {
  const [b] = await db<{ id: string }[]>`
    select b->>'id' as id from public.messages m, jsonb_array_elements(m.interactive->'buttons') b
    where m.conversation_id = ${a.conversationId} and b->>'title' = ${title} order by m.created_at desc limit 1`;
  if (b === undefined) throw new Error(`no button ${title}`);
  return { body: title, contentType: "reply", replyId: b.id };
};
const method = (value: "form" | "location") =>
  db`update public.restaurant_settings set delivery_address_method = ${value} where restaurant_id = ${a.restaurantId}`;
const fees = (json: string) =>
  db`update public.restaurant_settings set delivery_fees = ${json}::text::jsonb where restaurant_id = ${a.restaurantId}`;
const customer = async () => (await getCustomer(deps, att(), { customerId: a.customerId })).customer;
const att = () => userCtx(a.restaurantId, a.attendantId, "attendant");
const admin = () => userCtx(a.restaurantId, a.adminId, "admin");
const manual = (over: Record<string, unknown> = {}) =>
  createOrder(deps, att(), {
    customerId: a.customerId,
    items: [{ menuItemId: a.menuItemId, sizeId: a.menuItemSizeId, qty: 1 }],
    fulfillment: "delivery",
    paymentMethod: "pix",
    source: "counter",
    ...over,
  });
const setFee = (orderId: string, deliveryFeeCents: number) =>
  setOrderDeliveryFee(deps, att(), { orderId, deliveryFeeCents });
const savePin = (p = PIN) =>
  db`update public.customers set latitude = ${p.latitude}, longitude = ${p.longitude}, numero = '342',
     complemento = 'apto 12' where id = ${a.customerId}`;
/** A later order: the saved pin is in the cart, and the customer got the question. */
async function readyToConfirm() {
  await savePin();
  await turn(await receive({}), [order(), ...ask]);
}

beforeAll(async () => {
  db = await createTestDb();
  deps = createTestServiceDeps(db, { clock: { now: () => new Date(t) } });
  a = await seedRestaurant(db, "address-location");
  for (let weekday = 0; weekday <= 6; weekday++)
    await db`insert into public.business_hours (restaurant_id, weekday, enabled, opens_at, closes_at)
             values (${a.restaurantId}, ${weekday}, true, '00:00', '23:59')
             on conflict (restaurant_id, weekday) do update set enabled = true, opens_at = '00:00', closes_at = '23:59'`;
  await db`insert into public.ai_settings (restaurant_id, enabled) values (${a.restaurantId}, true)
           on conflict (restaurant_id) do update set enabled = true`;
  await db`update public.messages set created_at = ${new Date(t - 3_600_000)} where conversation_id = ${a.conversationId}`;
  [{ phone }] = (await db`select phone from public.customers where id = ${a.customerId}`) as unknown as [
    { phone: string },
  ];
});
beforeEach(async () => {
  await method("location");
  await fees("[]");
  await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
  await db`update public.messages set form_answers = null where conversation_id = ${a.conversationId}`;
  await db`update public.conversations set ai_mode = 'auto', ai_pause_reason = null, ai_turn_claimed_at = null
           where id = ${a.conversationId}`;
  await db`update public.customers set name = phone, cep = null, logradouro = null, numero = null, bairro = null,
           complemento = null, cidade = null, uf = null, codigo_municipio = null, latitude = null, longitude = null
           where id = ${a.customerId}`;
});
afterAll(async () => db.end());

describe("the chat order with a pin", () => {
  test("pin, details, summary, order, with no question; the next order asks about the kept pin", async () => {
    await db`update public.customers set logradouro = 'Rua Velha', numero = '1', bairro = 'Sul', cep = '01001000'
             where id = ${a.customerId}`;
    // A saved address is confirmed, and "Outro endereço" leads to the pin.
    await turn(await receive({}), [order(), ...ask]);
    await turn(await receive(await button("Outro endereço")), [{ text: "Me envia a localização?" }]);
    await turn(await sendPin(), [{ text: "Qual é o número?" }]);
    expect(await cart()).toMatchObject({ ...PIN, logradouro: null, numero: null, bairro: null });
    const calls = await turn(await sendDetails(), [
      tool("send_address_confirmation"),
      tool("send_order_summary"),
      { text: "" },
    ]);
    expect(calls).toMatchObject([
      { ok: false, error_code: "not_needed" },
      { ok: true, error_code: null },
    ]);
    await turn(await receive(await button("Confirmar")), []);

    const placed = await cart();
    expect(placed.status).toBe("placed");
    const view = await getOrder(deps, att(), { orderId: placed.order_id as string });
    expect(view).toMatchObject({ logradouro: null, numero: "342", complemento: "apto 12", cep: null });
    expect(view.mapUrl).toBe(mapsUrl(PIN));
    expect(view.addressLine).toStartWith("Localização no mapa, 342 - apto 12");
    expect(await customer()).toMatchObject({ ...PIN, logradouro: null, numero: "342", bairro: null, cep: null });

    const next = await turn(await receive({ body: "quero mais uma" }), [order(), tool("send_order_summary"), ...ask]);
    expect(next.map((c) => c.error_code)).toEqual([null, "cart_incomplete", null]);
    await turn(await receive(await button("Sim, entregar aqui")), [tool("send_order_summary"), { text: "" }]);
    expect(await confirmed()).toBe(true);
  });

  test("a typed address needs no question, and the saved street does", async () => {
    await db`update public.customers set logradouro = 'Rua Velha', numero = '1', bairro = 'Sul' where id = ${a.customerId}`;
    const address = (logradouro: string) =>
      update({ address: { logradouro, numero: "5", bairro: "Centro", complemento: null } });
    const codes = async (street: string) =>
      (await turn(await receive({}), [order(), address(street), tool("send_order_summary"), { text: "" }])).map(
        (c) => c.error_code,
      );
    expect(await codes("rua velha")).toEqual([null, null, "cart_incomplete"]);
    expect(await codes("Rua Nova")).toEqual([null, null, null]);
  });

  test("the pin and the details count when they arrive before one turn", async () => {
    await turn(await receive({}), [order(), { text: "Me envia a localização?" }]);
    await sendPin();
    await turn(await sendDetails(), [{ text: "ok" }]);
    expect(await cart()).toMatchObject({ ...PIN, numero: "342" });
  });

  test("no neighborhood and no fee: the customer reads A confirmar until staff set it", async () => {
    await fees('[{"neighborhood":"Centro","fee_cents":99900}]');
    await db`update public.automatic_messages set enabled = true
             where restaurant_id = ${a.restaurantId} and kind in ('order_received', 'order_confirmed')`;
    await db`insert into public.automatic_messages (restaurant_id, kind, enabled, body)
             select ${a.restaurantId}, k, true, 'Pedido {{pedido}}' from unnest(array['order_received','order_confirmed']) k
             on conflict (restaurant_id, kind) do update set enabled = true`;
    await turn(await receive({}), [order(), { text: "Me envia a localização?" }]);
    await turn(await sendPin(), [{ text: "Tem número ou complemento?" }]);
    const summary = [tool("send_order_summary"), { text: "" }];
    expect(await turn(await sendDetails({ numero: "S/N", complemento: null }), summary)).toMatchObject([{ ok: true }]);
    const last = async (like: string) =>
      (
        await db<{ body: string }[]>`
          select body from public.messages where conversation_id = ${a.conversationId} and direction = 'out'
            and body like ${like} order by created_at desc limit 1`
      )[0]?.body;
    expect(await last("Seu pedido:%")).toMatch(
      /Taxa de entrega — A confirmar\n\*Total: R\$\s[\d,]+ \+ taxa de entrega\*/,
    );
    await turn(await receive(await button("Confirmar")), []);

    const id = (await cart()).order_id as string;
    const created = await getOrder(deps, att(), { orderId: id });
    expect(created).toMatchObject({ bairro: null, numero: "S/N", deliveryFeeCents: 0, deliveryFeePending: true });
    expect(created.totalCents).toBe(created.subtotalCents);
    const texts = async () =>
      (
        await db<{ body: string }[]>`
          select body from public.messages where order_id = ${id} and automatic_kind is not null order by created_at`
      ).map((m) => m.body.endsWith("\n\nTaxa de entrega: A confirmar"));
    expect(await texts()).toEqual([true]);
    if (created.status === "aguardando") {
      await changeOrderStatus(deps, att(), { orderId: id, toStatus: "confirmado" });
      expect(await texts()).toEqual([true, true]);
    }

    await setFee(id, 1400);
    const set = await getOrder(deps, att(), { orderId: id });
    expect(set).toMatchObject({ deliveryFeeCents: 1400, deliveryFeePending: false });
    expect(set.totalCents).toBe(set.subtotalCents + 1400);
  });

  test("with the method `form`, a pin changes nothing", async () => {
    await method("form");
    await turn(await receive({}), [order(), { text: "Qual é o endereço?" }]);
    await turn(await sendPin(), [{ text: "ok" }]);
    expect(await cart()).toMatchObject({ latitude: null, longitude: null });
  });
});

describe("the forms after a complete address (FR-294)", () => {
  const say = (buttons: string, text = "Como vai pagar?") => tool("reply_with_buttons", { text, buttons });
  const lastButtons = async () =>
    (
      await db<{ interactive: { kind: string } | null }[]>`
        select interactive from public.messages where conversation_id = ${a.conversationId} and direction = 'out'
        order by created_at desc limit 1`
    )[0]?.interactive;

  test("the payment question with an address form is refused, and the same turn sends the payment list", async () => {
    const noPayment = update({
      items: [{ menu_item_id: a.menuItemId, size_id: a.menuItemSizeId, quantity: 2, notes: null }],
      fulfillment: "delivery",
      customer_name: "Ana",
    });
    await turn(await receive({}), [noPayment, { text: "Me envia a localização?" }]);
    expect(await turn(await sendPin(), [say("address_details", "Tem número?"), { text: "" }])).toMatchObject([
      { ok: true },
    ]);
    const calls = await turn(await sendDetails({ numero: "132", complemento: null }), [
      say("address"),
      say("address_details"),
      say("payment"),
      { text: "" },
    ]);
    expect(calls.map((c) => c.error_code)).toEqual(["not_needed", "not_needed", null]);
    expect(await lastButtons()).toMatchObject({ kind: "list" });
  });

  test("the forms still open while the address is missing, or after Outro endereço", async () => {
    await turn(await receive({}), [order(), { text: "Me envia a localização?" }]);
    expect(
      await turn(await receive({ body: "não sei enviar" }), [say("address", "Qual é o endereço?"), { text: "" }]),
    ).toMatchObject([{ ok: true }]);
    await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
    await readyToConfirm();
    const other = await receive(await button("Outro endereço"));
    expect(await turn(other, [say("address", "Qual é o endereço?"), { text: "" }])).toMatchObject([{ ok: true }]);
  });
});

describe("the confirmation (FR-288)", () => {
  test("the server refuses the summary without it, also when the model claims it", async () => {
    await savePin();
    const calls = await turn(await receive({}), [
      order(),
      update({ address_confirmed: true }),
      tool("send_order_summary"),
      { text: "" },
    ]);
    expect(calls[2]).toMatchObject({ ok: false, error_code: "cart_incomplete" });
    expect((await cart()).address_confirmed_key).toBeNull();
  });

  test("a typed yes counts after the question, and not for an address changed with it", async () => {
    await readyToConfirm();
    await turn(await receive({ body: "sim, mas é número 9" }), [
      update({ address_confirmed: true, address: { logradouro: null, numero: "9", bairro: null, complemento: null } }),
      { text: "" },
    ]);
    expect(await confirmed()).toBe(false);
    await turn(await receive({ body: "?" }), ask);
    await turn(await receive({ body: "isso" }), [update({ address_confirmed: true }), { text: "" }]);
    expect(await confirmed()).toBe(true);
  });

  test("an old button does not confirm another pin", async () => {
    await readyToConfirm();
    const old = await button("Sim, entregar aqui");
    await savePin(OTHER);
    await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
    await turn(await receive({}), [order(), ...ask]);
    await turn(await receive(old), [{ text: "ok" }]);
    expect((await cart()).address_confirmed_key).toBeNull();
  });

  test("Outro endereço and the new pin before one turn: no second question", async () => {
    await readyToConfirm();
    await receive(await button("Outro endereço"));
    await sendPin(OTHER);
    expect(await turn(await sendDetails(), [tool("send_order_summary"), { text: "" }])).toMatchObject([{ ok: true }]);
  });

  test("Outro endereço takes the confirmation back", async () => {
    await readyToConfirm();
    const no = await button("Outro endereço");
    await turn(await receive(await button("Sim, entregar aqui")), [{ text: "Como vai pagar?" }]);
    expect(await confirmed()).toBe(true);
    const calls = await turn(await receive(no), [tool("send_order_summary"), { text: "Me envia a localização?" }]);
    expect(calls[0]).toMatchObject({ ok: false, error_code: "cart_incomplete" });
  });

  test("a saved pin comes back with its own buttons", async () => {
    await savePin();
    await turn(await receive({}), [order(), ...ask]);
    expect(await cart()).toMatchObject({ ...PIN, numero: "342", complemento: "apto 12" });
    await turn(await receive(await button("Sim, entregar aqui")), [{ text: "ok" }]);
    expect(await confirmed()).toBe(true);
  });
});

describe("staff set the fee (FR-292)", () => {
  const codes = async (p: Promise<unknown>) => {
    const e = await p.catch((x: unknown) => x);
    return e instanceof AppError ? [e.code, e.details?.[0]?.code] : e;
  };
  const pinned = async (over: Record<string, unknown> = {}) => {
    await savePin();
    return (await manual(over)).id;
  };

  test("a correction is allowed, and each change is audited", async () => {
    const id = await pinned();
    await setFee(id, 1000);
    await setFee(id, 0);
    const rows = await db<{ context: unknown }[]>`
      select context from public.audit_logs where entity_id = ${id} and action = 'order.delivery_fee_set' order by created_at, id`;
    expect(rows.map((r) => r.context)).toEqual(
      expect.arrayContaining([
        { from: null, to: 1000 },
        { from: 1000, to: 0 },
      ]),
    );
    expect(await getOrder(deps, att(), { orderId: id })).toMatchObject({
      deliveryFeePending: false,
      deliveryFeeCents: 0,
    });
  });
  test("cash that no longer covers the total is cleared; cash that does stays", async () => {
    const id = await pinned({ paymentMethod: "dinheiro", changeForCents: 100_00 });
    expect(await setFee(id, 100)).toMatchObject({ changeCleared: false });
    expect(await setFee(id, 99_00)).toMatchObject({ changeCleared: true });
    expect((await getOrder(deps, att(), { orderId: id })).changeForCents).toBeNull();
  });
  test("no change for a typed address, a cancelled order, an invoiced order, or another restaurant", async () => {
    const typed = await manual({ logradouro: "Rua B", numero: "9", bairro: "Centro" });
    expect((await getOrder(deps, att(), { orderId: typed.id })).deliveryFeePending).toBe(false);
    expect(await codes(setFee(typed.id, 1))).toEqual(["conflict", "not_location"]);
    const cancelled = await pinned();
    await changeOrderStatus(deps, att(), { orderId: cancelled, toStatus: "cancelado" });
    expect(await codes(setFee(cancelled, 1))).toEqual(["conflict", "order_cancelled"]);
    const invoiced = await pinned();
    await db`insert into public.order_invoices (restaurant_id, order_id, kind, status, created_by)
             values (${a.restaurantId}, ${invoiced}, 'nfce', 'authorized', ${a.adminId})`;
    expect(await codes(setFee(invoiced, 1))).toEqual(["conflict", "invoice_active"]);
    const b = await seedRestaurant(db, `address-location-b-${crypto.randomUUID().slice(0, 6)}`);
    const other = setOrderDeliveryFee(deps, userCtx(b.restaurantId, b.adminId, "admin"), {
      orderId: await pinned(),
      deliveryFeeCents: 1,
    });
    expect(((await codes(other)) as string[])[0]).toBe("not_found");
  });
  test("no invoice while the fee is pending", async () => {
    const id = await pinned();
    await changeOrderStatus(deps, att(), { orderId: id, toStatus: "confirmado" });
    await changeOrderStatus(deps, att(), { orderId: id, toStatus: "pronto" });
    const r = await issueInvoice(deps, att(), { orderId: id, kind: "nfce" });
    expect(r).toMatchObject({ outcome: "blocked", problems: [{ code: "fee_pending" }] });
  });
  test("with the method `form`, a saved pin keeps the fixed fee", async () => {
    await method("form");
    expect((await getOrder(deps, att(), { orderId: await pinned() })).deliveryFeePending).toBe(false);
  });
});

describe("orders and customers with a pin (FR-289, FR-290)", () => {
  const paths = async (p: Promise<unknown>) => {
    const e = await p.catch((x: unknown) => x);
    return e instanceof AppError ? e.details?.map((d) => d.path) : e;
  };

  test("a manual order to the saved pin needs no street and takes the pin", async () => {
    await savePin();
    const created = await manual({ numero: "342" });
    expect((await getOrder(deps, att(), { orderId: created.id })).mapUrl).toBe(mapsUrl(PIN));
  });
  test("another number or street does not take it", async () => {
    await savePin();
    expect(await paths(manual({ numero: "9" }))).toEqual(["logradouro", "bairro"]);
    const created = await manual({ logradouro: "Rua B", numero: "9", bairro: "Centro" });
    expect((await getOrder(deps, att(), { orderId: created.id })).mapUrl).toBeNull();
  });
  test("a cleared street is an error, not a copy of the saved one", async () => {
    await savePin();
    await db`update public.customers set logradouro = 'Rua A', bairro = 'Centro' where id = ${a.customerId}`;
    expect(await paths(manual({ logradouro: "", bairro: "Centro" }))).toEqual(["logradouro"]);
    await db`update public.customers set latitude = null, longitude = null where id = ${a.customerId}`;
    expect(await paths(manual())).toEqual(["logradouro", "bairro"]);
  });
  test("a manual order to the saved pin needs no neighborhood with fees by neighborhood", async () => {
    await savePin();
    await fees('[{"neighborhood":"Centro","fee_cents":99900}]');
    expect((await manual()).code).toStartWith("ORD-");
  });
  test("a first street keeps the pin, another street drops it, and the attendant can remove it", async () => {
    await savePin();
    const edit = (over: object) => updateCustomer(deps, att(), { customerId: a.customerId, ...over });
    expect(await edit({ logradouro: "Rua A" })).toMatchObject(PIN);
    expect(await edit({ logradouro: "rua a", numero: "343" })).toMatchObject(PIN);
    expect(await edit({ logradouro: "Rua B" })).toMatchObject({ latitude: null, longitude: null });
    await savePin();
    expect(await edit({ removeLocation: true })).toMatchObject({ latitude: null, longitude: null, numero: "342" });
  });
  test("the invoice of an order to an old pin asks for the address and never uses the new one", async () => {
    await savePin();
    const { id } = await manual();
    await setFee(id, 0);
    await db`update public.customers set logradouro = 'Rua Nova', bairro = 'Norte', cep = '01001000',
             latitude = ${OTHER.latitude}, longitude = ${OTHER.longitude} where id = ${a.customerId}`;
    await db`update public.orders set status = 'confirmado' where id = ${id}`;
    await db`update public.orders set status = 'pronto' where id = ${id}`;
    const r = await issueInvoice(deps, att(), { orderId: id, kind: "nfce" });
    expect(r.outcome).toBe("blocked");
    const missing = r.outcome === "blocked" ? r.problems.map((p) => p.path) : [];
    expect(missing).toEqual(expect.arrayContaining(["address.logradouro", "address.bairro", "address.cep"]));
    await issueInvoice(deps, att(), { orderId: id, kind: "nfce", fill: { logradouro: "Rua do Pino" } });
    expect((await customer()).logradouro).toBe("Rua Nova");
    expect((await getOrder(deps, att(), { orderId: id })).logradouro).toBe("Rua do Pino");
  });
  test("the database refuses half a pin and a delivery with no address", async () => {
    const half = await db`update public.customers set latitude = 1 where id = ${a.customerId}`.catch((e) => e);
    expect(String(half)).toContain("customers_location");
    const none = await db`update public.orders set logradouro = null, latitude = null, longitude = null
      where restaurant_id = ${a.restaurantId} and fulfillment = 'delivery'`.catch((e) => e);
    expect(String(none)).toContain("orders_delivery_address");
  });
});

test("the setting is saved, and `form` is the default (FR-285)", async () => {
  const { preferences } = await getSettings(deps, admin(), undefined);
  expect(preferences.deliveryAddressMethod).toBe("location");
  await saveOrderPreferences(deps, admin(), { ...preferences, deliveryAddressMethod: undefined });
  expect((await getSettings(deps, admin(), undefined)).preferences.deliveryAddressMethod).toBe("form");
});
