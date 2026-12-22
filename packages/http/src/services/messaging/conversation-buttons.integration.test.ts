// covers FR-272
import { afterAll, beforeAll, expect, test } from "bun:test";
import { buttonSet } from "@mt/core";
import type { Db } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";

import { createTestServiceDeps, userCtx } from "../../testing";
import { getConversation } from "./conversations";

let db: Db;
let a: RestaurantFixture;

beforeAll(async () => {
  db = await createTestDb();
  a = await seedRestaurant(db, "inbox-buttons");
});
afterAll(async () => db.end());

test("a message lists its button titles, and other messages list none", async () => {
  await db`insert into public.messages (restaurant_id, conversation_id, direction, body, status, interactive)
           values (${a.restaurantId}, ${a.conversationId}, 'out', 'Como vai pagar?', 'sent',
             ${JSON.stringify(buttonSet("payment"))}::text::jsonb)`;
  const detail = await getConversation(createTestServiceDeps(db), userCtx(a.restaurantId, a.attendantId, "attendant"), {
    conversationId: a.conversationId,
  });
  const withButtons = detail.messages.find((m) => m.body === "Como vai pagar?");
  expect(withButtons?.buttons).toEqual(["Pix", "Dinheiro", "Cartão de crédito", "Cartão de débito"]);
  for (const m of detail.messages.filter((x) => x !== withButtons)) expect(m.buttons).toEqual([]);
});
