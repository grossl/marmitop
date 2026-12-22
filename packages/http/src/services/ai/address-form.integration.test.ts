// covers FR-283, FR-275, FR-278, FR-279, FR-270, NFR-001
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  ADDRESS_FORM_REPLY_ID,
  addressFormBody,
  buttonSet,
  type CartAddress,
  type GatewayMessage,
  ScriptedAssistantModel,
  type ScriptedStep,
} from "@mt/core";
import { type Db, withRestaurantContext } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";

import { toDbContext } from "../../context";
import type { ServiceDeps } from "../../deps";
import { createTestServiceDeps } from "../../testing";
import { systemCtx } from "../whatsapp/connection";
import { applyGatewayMessage } from "../whatsapp/gateway-events";
import { runAiTurn } from "./turn";

let db: Db;
let deps: ServiceDeps;
let a: RestaurantFixture;
let phone: string;
let t = Date.parse("2026-10-13T15:00:00Z");
const ADDRESS: CartAddress = { logradouro: "Rua Nova", numero: "99", bairro: "Centro", complemento: null };

const apply = (m: Partial<GatewayMessage>) => {
  t += 1000;
  const message: GatewayMessage = {
    externalId: `form-${crypto.randomUUID()}`,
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
  return withRestaurantContext(
    db,
    toDbContext(systemCtx(a.restaurantId)),
    (tx) => applyGatewayMessage(tx, deps, a.restaurantId, message),
    deps.contextOptions,
  );
};

/** Stores a customer message through the webhook path. Returns its id. */
async function receive(m: Partial<GatewayMessage>): Promise<string> {
  const r = await apply(m);
  if (r.action !== "ingested") throw new Error(r.action);
  return r.messageId;
}
const submit = (address: CartAddress = ADDRESS) =>
  receive({
    body: addressFormBody(address),
    contentType: "form",
    replyId: ADDRESS_FORM_REPLY_ID,
    addressForm: address,
  });
async function turn(triggerMessageId: string, steps: ScriptedStep[]) {
  t += 1000;
  return runAiTurn(deps, new ScriptedAssistantModel(steps), {
    v: 1,
    restaurantId: a.restaurantId,
    conversationId: a.conversationId,
    triggerMessageId,
    enqueuedAt: new Date(t).toISOString(),
  });
}
const cartStep = (fulfillment: "pickup" | "delivery"): ScriptedStep => ({
  tools: [
    {
      name: "update_cart",
      input: {
        items: [{ menu_item_id: a.menuItemId, size_id: a.menuItemSizeId, quantity: 1, notes: null }],
        fulfillment,
        address: null,
        customer_name: "Ana",
        payment_method: "pix",
        change: null,
      },
    },
  ],
});
const cart = async () =>
  (
    await db<Record<string, unknown>[]>`
      select status, fulfillment, logradouro, numero, bairro, complemento, version from public.ai_carts
      where conversation_id = ${a.conversationId} order by (status = 'open') desc, updated_at desc limit 1`
  )[0];
const pending = async () =>
  (
    await db<{ n: number }[]>`
      select count(*)::int as n from public.messages
      where conversation_id = ${a.conversationId} and form_answers is not null`
  )[0]!.n;

beforeAll(async () => {
  db = await createTestDb();
  deps = createTestServiceDeps(db, { clock: { now: () => new Date(t) } });
  a = await seedRestaurant(db, "address-form");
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
  await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
  await db`update public.messages set form_answers = null where conversation_id = ${a.conversationId}`;
  await db`update public.conversations set ai_mode = 'auto', ai_pause_reason = null, ai_turn_claimed_at = null
           where id = ${a.conversationId}`;
  await db`update public.customers set name = phone, logradouro = null, numero = null, bairro = null, complemento = null
           where id = ${a.customerId}`;
});
afterAll(async () => db.end());

describe("form answers (FR-278)", () => {
  test("reach the cart with no model tool call, and then leave the message", async () => {
    await turn(await receive({}), [cartStep("delivery"), { text: "Qual é o endereço?" }]);
    const id = await submit();
    expect(await pending()).toBe(1);
    await turn(id, [{ text: "Certo!" }]);
    expect(await cart()).toMatchObject({ status: "open", fulfillment: "delivery", ...ADDRESS });
    expect(await pending()).toBe(0);
  });

  test("count when the customer writes again before the turn", async () => {
    await turn(await receive({}), [cartStep("delivery"), { text: "Qual é o endereço?" }]);
    await submit();
    await turn(await receive({ body: "pronto" }), [{ text: "Certo!" }]);
    expect(await cart()).toMatchObject(ADDRESS);
  });

  test("make an old Confirmar button out of date (FR-270)", async () => {
    await db`update public.customers set logradouro = 'Rua Velha', numero = '1', bairro = 'Sul' where id = ${a.customerId}`;
    await turn(await receive({}), [
      cartStep("delivery"),
      { tools: [{ name: "send_order_summary", input: {} }] },
      { text: "" },
    ]);
    const [button] = await db<{ id: string }[]>`
      select interactive->'buttons'->0->>'id' as id from public.messages
      where conversation_id = ${a.conversationId} and interactive->>'kind' = 'buttons' order by created_at desc limit 1`;
    await submit();
    await turn(await receive({ body: "Confirmar", contentType: "reply", replyId: button!.id }), [
      { text: "Novo resumo" },
    ]);
    expect(await cart()).toMatchObject({ status: "open", ...ADDRESS });
  });

  test("change nothing in a placed order", async () => {
    await turn(await receive({}), [cartStep("pickup"), { text: "ok" }]);
    await db`update public.ai_carts set status = 'placed' where conversation_id = ${a.conversationId}`;
    await turn(await submit(), [{ text: "ok" }]);
    expect(await cart()).toMatchObject({ status: "placed", fulfillment: "pickup", logradouro: null });
    expect(await pending()).toBe(0);
  });
});

describe("a form that WhatsApp fails (FR-279)", () => {
  async function sentForm(): Promise<string> {
    await turn(await receive({}), [
      cartStep("delivery"),
      { tools: [{ name: "reply_with_buttons", input: { text: "Qual é o endereço?", buttons: "address" } }] },
      { text: "" },
    ]);
    const externalId = `out-${crypto.randomUUID()}`;
    const [m] = await db<{ interactive: unknown }[]>`
      update public.messages set external_id = ${externalId}, status = 'sent'
      where id = (select id from public.messages where conversation_id = ${a.conversationId}
                  and interactive->>'kind' = 'form' order by created_at desc limit 1)
      returning interactive`;
    expect(m!.interactive).toEqual(buttonSet("address"));
    return externalId;
  }
  const texts = async () =>
    (
      await db<{ n: number }[]>`
        select count(*)::int as n from public.messages
        where conversation_id = ${a.conversationId} and direction = 'out' and body = 'Qual é o endereço?'
          and interactive is null and created_at > ${new Date(t - 10_000)}`
    )[0]!.n;

  test("sends the text once, also when the event repeats", async () => {
    const externalId = await sentForm();
    const before = await texts();
    const failed = { externalId, direction: "out", status: "failed" } as const;
    await apply(failed);
    await apply(failed);
    expect(await texts()).toBe(before + 1);
  });

  test("sends nothing when the customer already wrote", async () => {
    const externalId = await sentForm();
    await receive({ body: "rua nova 99, centro" });
    const before = await texts();
    await apply({ externalId, direction: "out", status: "failed" });
    expect(await texts()).toBe(before);
  });
});

describe("a picked neighborhood (FR-283)", () => {
  test("takes the saved name in the cart and in the message", async () => {
    await db`update public.restaurant_settings set
      delivery_fees = '[{"neighborhood":"Jardim América","fee_cents":900}]'::jsonb where restaurant_id = ${a.restaurantId}`;
    await turn(await receive({}), [cartStep("delivery"), { text: "Qual é o endereço?" }]);
    const id = await submit({ ...ADDRESS, bairro: "Jardim America" });
    const [m] = await db<{ body: string }[]>`select body from public.messages where id = ${id}`;
    expect(m?.body).toContain("Bairro: Jardim América");
    await turn(id, [{ text: "Certo!" }]);
    expect(await cart()).toMatchObject({ bairro: "Jardim América" });
    await db`update public.restaurant_settings set delivery_fees = '[]'::jsonb where restaurant_id = ${a.restaurantId}`;
  });
});
