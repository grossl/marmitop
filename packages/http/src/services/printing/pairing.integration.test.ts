// covers FR-255, FR-256
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AppError, hashApiKey } from "@mt/core";
import type { Db } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";

import type { ServiceDeps } from "../../deps";
import { createTestServiceDeps, userCtx } from "../../testing";
import { getSettings } from "../admin/settings";
import { authenticateApiKey, createDbApiKeyDirectory } from "../public-api/api-keys";
import { approvePrintPairing, redeemPrintPairing } from "./pairing";

let db: Db;
let deps: ServiceDeps;
let a: RestaurantFixture;

const verifier = "v".repeat(50);
const request = {
  port: 47813,
  state: "s".repeat(32),
  challenge: createHash("sha256").update(verifier).digest("base64url"),
  device: "Caixa 1",
};
const admin = () => userCtx(a.restaurantId, a.adminId, "admin");
const errorCode = (p: Promise<unknown>) =>
  p.then(
    () => "no error",
    (e) => (e instanceof AppError ? e.code : String(e)),
  );

async function approve() {
  const url = new URL((await approvePrintPairing(deps, admin(), request)).redirectUrl);
  return { url, code: url.searchParams.get("code") ?? "" };
}

beforeAll(async () => {
  db = await createTestDb();
  deps = createTestServiceDeps(db);
  a = await seedRestaurant(db, "pairing-a");
});

afterAll(async () => {
  await db.end();
});

describe("print app pairing", () => {
  test("the approval goes to loopback with the state, and stores only a hash", async () => {
    const { url, code } = await approve();
    expect(url.origin).toBe("http://127.0.0.1:47813");
    expect(url.pathname).toBe("/callback");
    expect(url.searchParams.get("state")).toBe(request.state);
    const rows = await db`select * from public.print_pairings where code_hash = ${hashApiKey(code)}`;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(code);
  });

  test("an attendant cannot approve", async () => {
    const ctx = userCtx(a.restaurantId, a.attendantId, "attendant");
    expect(await errorCode(approvePrintPairing(deps, ctx, request))).toBe("forbidden");
  });

  test("a code gives one print key of the restaurant and turns printing on", async () => {
    await db`update public.restaurant_settings set auto_print_orders = false where restaurant_id = ${a.restaurantId}`;
    const { code } = await approve();
    const paired = await redeemPrintPairing(deps, { code, code_verifier: verifier });
    const ctx = await authenticateApiKey(createDbApiKeyDirectory(deps), `Bearer ${paired.api_key}`);
    expect(ctx).toMatchObject({ restaurantId: a.restaurantId, scope: "print", role: "attendant" });

    const settings = await getSettings(deps, admin(), undefined);
    expect(settings.preferences.autoPrintOrders).toBe(true);
    expect(settings.integrations.apiKeys.find((k) => k.id === ctx.apiKeyId)).toMatchObject({
      name: "Caixa 1",
      scope: "print",
    });
    expect(await errorCode(redeemPrintPairing(deps, { code, code_verifier: verifier }))).toBe("unauthorized");
  });

  test("two redeems of one code at the same time give one key", async () => {
    const { code } = await approve();
    const results = await Promise.allSettled([
      redeemPrintPairing(deps, { code, code_verifier: verifier }),
      redeemPrintPairing(deps, { code, code_verifier: verifier }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  test("a wrong verifier fails and does not use the code up", async () => {
    const { code } = await approve();
    expect(await errorCode(redeemPrintPairing(deps, { code, code_verifier: "w".repeat(50) }))).toBe("unauthorized");
    expect((await redeemPrintPairing(deps, { code, code_verifier: verifier })).api_key).toStartWith("mtk_live_");
  });

  test("an expired code fails", async () => {
    const { code } = await approve();
    await db`update public.print_pairings set expires_at = now() - interval '1 second' where code_hash = ${hashApiKey(code)}`;
    expect(await errorCode(redeemPrintPairing(deps, { code, code_verifier: verifier }))).toBe("unauthorized");
  });
});
