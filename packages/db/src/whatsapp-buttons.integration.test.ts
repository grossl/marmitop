// covers FR-264, FR-265, FR-273, FR-274 (migration 0038)
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Db } from "@mt/db";
import { CHECK_VIOLATION, createTestDb, errorCode, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";

let db: Db;
let a: RestaurantFixture;

beforeAll(async () => {
  db = await createTestDb();
  a = await seedRestaurant(db, "btn-a");
});
beforeEach(async () => {
  await db`delete from public.ai_carts where restaurant_id = ${a.restaurantId}`;
});
afterAll(async () => db.end());

const BUTTONS = JSON.stringify({ kind: "buttons", buttons: [{ id: "mt:pickup", title: "Retirada" }] });

const message = (
  direction: "in" | "out",
  over: { interactive?: string; replyId?: string; template?: string } = {},
) => db`
  insert into public.messages (restaurant_id, conversation_id, direction, body, status, interactive, reply_id,
    template_name, template_language)
  values (${a.restaurantId}, ${a.conversationId}, ${direction}, 'oi', 'pending',
    ${over.interactive ?? null}::text::jsonb, ${over.replyId ?? null},
    ${over.template ?? null}, ${over.template ? "pt_BR" : null})`;

const cart = (method: string | null, answered: boolean, change: number | null) => db`
  insert into public.ai_carts (restaurant_id, conversation_id, payment_method, change_answered, change_for_cents)
  values (${a.restaurantId}, ${a.conversationId}, ${method}, ${answered}, ${change})`;

describe("messages.interactive and messages.reply_id", () => {
  test("an outbound message holds buttons, and an inbound one holds a reply id", async () => {
    expect(await errorCode(() => message("out", { interactive: BUTTONS }))).toBeNull();
    expect(await errorCode(() => message("in", { replyId: "mt:pickup" }))).toBeNull();
    expect(await errorCode(() => message("in", { replyId: "x".repeat(256) }))).toBeNull();
  });
  test("wrong rows are refused", async () => {
    expect(await errorCode(() => message("in", { interactive: BUTTONS }))).toBe(CHECK_VIOLATION);
    expect(await errorCode(() => message("out", { replyId: "mt:pickup" }))).toBe(CHECK_VIOLATION);
    expect(await errorCode(() => message("in", { replyId: "x".repeat(257) }))).toBe(CHECK_VIOLATION);
    expect(await errorCode(() => message("in", { replyId: "" }))).toBe(CHECK_VIOLATION);
    expect(await errorCode(() => message("out", { interactive: BUTTONS, template: "pedido" }))).toBe(CHECK_VIOLATION);
  });
});

describe("ai_carts payment", () => {
  test.each([
    [null, false, null],
    ["pix", false, null],
    ["dinheiro", false, null],
    ["dinheiro", true, null],
    ["dinheiro", true, 10_000],
  ] as const)("accepts %p %p %p", async (method, answered, change) => {
    expect(await errorCode(() => cart(method, answered, change))).toBeNull();
  });
  test.each([
    ["cheque", false, null],
    [null, true, null],
    ["pix", true, null],
    ["pix", true, 10_000],
    ["dinheiro", false, 10_000],
    ["dinheiro", true, 0],
  ] as const)("refuses %p %p %p", async (method, answered, change) => {
    expect(await errorCode(() => cart(method, answered, change))).toBe(CHECK_VIOLATION);
  });
});
