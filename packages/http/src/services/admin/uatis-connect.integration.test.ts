// covers FR-260, FR-261, FR-262, FR-263 (ADR-046)
// Needs the local stack (`bun run dev:stack`) or TEST_DATABASE_URL.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AppError, FakeGateway, GatewayError } from "@mt/core";
import type { Db } from "@mt/db";
import { asService, createTestDb, type RestaurantFixture, seedRestaurant } from "@mt/db/test-harness";

import type { UatisConnectClient, UatisConnectToken } from "../../adapters/uatis-connect";
import type { ServiceDeps } from "../../deps";
import { createTestServiceDeps, userCtx } from "../../testing";
import { connectWhatsApp, disconnectWhatsApp, loadIntegrationsState } from "./integrations";
import { openSecret } from "./internal";
import { completeUatisConnect, startUatisConnect, uatisConnectAvailability } from "./uatis-connect";
import {
  CONNECT_OWNS_WEBHOOK_ERROR,
  disableUatisWebhook,
  enableUatisWebhook,
  getUatisWebhookStatus,
} from "./uatis-webhook";

const PUBLIC = "http://localhost:3101";
const API = "http://uatis.example.test";

let db: Db;
let a: RestaurantFixture;
let b: RestaurantFixture;
/** One FakeGateway per API key, so a test can see which key was revoked. */
let gateways: Map<string, FakeGateway>;
let nextToken: () => UatisConnectToken;
let exchangeError: GatewayError | null;

const admin = (f = a) => userCtx(f.restaurantId, f.adminId, "admin");
const attendant = () => userCtx(a.restaurantId, a.attendantId, "attendant");
const gatewayFor = (apiKey: string) => {
  let g = gateways.get(apiKey);
  if (!g) {
    g = new FakeGateway();
    gateways.set(apiKey, g);
  }
  return g;
};
const revoked = (apiKey: string) =>
  gateways.get(apiKey)?.calls.filter((c) => c.method === "disconnectConnect").length ?? 0;

let counter = 0;
function token(): UatisConnectToken {
  counter += 1;
  const n = String(counter).padStart(12, "0");
  return {
    organizationId: "11111111-1111-4111-8111-111111111111",
    organizationAddress: `pn-connect-${counter}`,
    apiKey: `obk_test_connect_${counter}`,
    apiKeyId: `22222222-2222-4222-8222-${n}`,
    webhookId: `33333333-3333-4333-8333-${n}`,
    webhookSecret: `whsec_connect_${counter}`,
  };
}

const client: UatisConnectClient = {
  apiUrl: API,
  authorizeUrl: ({ redirectUri, state, webhookUrl }) =>
    `http://uatis-dashboard.example.test/connect?client_id=marmitop&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&webhook_url=${encodeURIComponent(webhookUrl)}`,
  exchangeCode: async () => {
    if (exchangeError) throw exchangeError;
    return nextToken();
  },
};

function deps(
  overrides: { uatisConnect?: UatisConnectClient | undefined; publicUrl?: string | undefined } = {},
): ServiceDeps {
  return createTestServiceDeps(db, {
    gateways: {
      whatsapp: ({ apiKey }) => gatewayFor(apiKey),
      invoices: () => {
        throw new Error("unused");
      },
    },
    publicUrl: "publicUrl" in overrides ? overrides.publicUrl : PUBLIC,
    uatisConnect: "uatisConnect" in overrides ? overrides.uatisConnect : client,
  });
}

interface Row {
  base_url: string;
  phone_number_id: string;
  status: string;
  api_key_secret_id: string;
  webhook_secret_id: string | null;
  uatis_webhook_id: string | null;
  uatis_webhook_mode: string | null;
  uatis_organization_id: string | null;
  uatis_connect_key_id: string | null;
}
async function row(f = a): Promise<Row | undefined> {
  const [r] = await db<Row[]>`
    select base_url, phone_number_id, status, api_key_secret_id, webhook_secret_id, uatis_webhook_id,
           uatis_webhook_mode, uatis_organization_id, uatis_connect_key_id
    from public.integrations_whatsapp where restaurant_id = ${f.restaurantId}`;
  return r;
}
async function open(id: string, kind: "uatis_api_key" | "uatis_webhook_secret", f = a): Promise<string> {
  const ctx = { restaurantId: f.restaurantId, role: "admin" as const, actorType: "system" as const };
  return asService(db, { restaurantId: f.restaurantId, actorType: "system" }, (tx) =>
    openSecret(tx, deps(), ctx, id, kind),
  );
}

beforeAll(async () => {
  db = await createTestDb();
  a = await seedRestaurant(db, "uc-a");
  b = await seedRestaurant(db, "uc-b");
});

beforeEach(async () => {
  gateways = new Map();
  nextToken = token;
  exchangeError = null;
  for (const f of [a, b]) await disconnectWhatsApp(deps(), admin(f), undefined);
  gateways = new Map();
});

afterAll(async () => {
  await db.end();
});

describe("uatisConnectAvailability and startUatisConnect (FR-260)", () => {
  test("needs the client and a MT_PUBLIC_URL that passes FR-172", () => {
    expect(uatisConnectAvailability(deps())).toEqual({ available: true });
    expect(uatisConnectAvailability(deps({ uatisConnect: undefined }))).toEqual({
      available: false,
      reason: "not_configured",
    });
    expect(uatisConnectAvailability(deps({ publicUrl: undefined }))).toEqual({
      available: false,
      reason: "public_url",
    });
  });

  test("the URL carries this restaurant's webhook target", () => {
    const started = startUatisConnect(deps(), admin(), {
      redirectUri: "http://localhost:3100/api/uatis/callback",
      state: "s".repeat(32),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const url = new URL(started.url);
    expect(url.searchParams.get("webhook_url")).toBe(`${PUBLIC}/v1/webhooks/uatis/${a.restaurantId}`);
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3100/api/uatis/callback");
  });

  test("attendants cannot start or complete it", async () => {
    expect(() => startUatisConnect(deps(), attendant(), { redirectUri: "x", state: "s".repeat(32) })).toThrow(AppError);
    const error = await completeUatisConnect(deps(), attendant(), { code: "c".repeat(20) }).catch((e) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe("forbidden");
  });
});

describe("completeUatisConnect (FR-261)", () => {
  test("saves the key, the webhook secret, the line, the webhook, and the organization", async () => {
    const t = token();
    nextToken = () => t;
    expect(await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) })).toEqual({ ok: true });

    const r = await row();
    expect(r).toMatchObject({
      base_url: API,
      phone_number_id: t.organizationAddress,
      status: "connected",
      uatis_webhook_id: t.webhookId,
      uatis_webhook_mode: "push",
      uatis_organization_id: t.organizationId,
      uatis_connect_key_id: t.apiKeyId,
    });
    expect(await open(r?.api_key_secret_id ?? "", "uatis_api_key")).toBe(t.apiKey);
    expect(await open(r?.webhook_secret_id ?? "", "uatis_webhook_secret")).toBe(t.webhookSecret);

    const state = await asService(db, { restaurantId: a.restaurantId, actorType: "system" }, (tx) =>
      loadIntegrationsState(tx, admin()),
    );
    expect(state.whatsapp?.connectedVia).toBe("uatis_connect");
    expect(JSON.stringify(state)).not.toContain(t.apiKey);

    const [audit] = await db<{ context: Record<string, unknown> }[]>`
      select context from public.audit_logs where restaurant_id = ${a.restaurantId}
        and action = 'integration.whatsapp.uatis_connect' order by created_at desc limit 1`;
    expect(audit?.context).toMatchObject({
      api_key_id: t.apiKeyId,
      webhook_id: t.webhookId,
      last4: t.apiKey.slice(-4),
    });
    expect(JSON.stringify(audit?.context)).not.toContain(t.webhookSecret);
    // Only restaurant A changed.
    expect(await row(b)).toBeUndefined();
  });

  test("a refused code saves nothing", async () => {
    exchangeError = GatewayError.http(401);
    expect(await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) })).toEqual({
      ok: false,
      reason: "exchange_failed",
    });
    expect(await row()).toBeUndefined();
  });

  test("a failed save revokes the new key in Uatis", async () => {
    const t = { ...token(), organizationId: "not-a-uuid" };
    nextToken = () => t;
    expect(await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) })).toEqual({
      ok: false,
      reason: "save_failed",
    });
    expect(revoked(t.apiKey)).toBe(1);
    expect(await row()).toBeUndefined();
  });

  test("without the client it reports not_configured", async () => {
    expect(await completeUatisConnect(deps({ uatisConnect: undefined }), admin(), { code: "c".repeat(20) })).toEqual({
      ok: false,
      reason: "not_configured",
    });
  });
});

describe("reconnect (FR-262)", () => {
  test("a second Connect revokes the first Connect key and deletes its secrets", async () => {
    const first = token();
    nextToken = () => first;
    await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) });
    const before = await row();
    const second = token();
    nextToken = () => second;
    expect(await completeUatisConnect(deps(), admin(), { code: "d".repeat(20) })).toEqual({ ok: true });

    expect(revoked(first.apiKey)).toBe(1);
    expect(revoked(second.apiKey)).toBe(0);
    expect((await row())?.uatis_connect_key_id).toBe(second.apiKeyId);
    const old =
      await db`select id from public.secrets where id in ${db([before?.api_key_secret_id ?? "", before?.webhook_secret_id ?? ""])}`;
    expect(old).toHaveLength(0);
  });

  test("over a manual key, the old key is kept but its registered webhook is deleted", async () => {
    await connectWhatsApp(deps(), admin(), {
      baseUrl: "https://uatis.example.test",
      apiKey: "obk_test_typed_by_hand",
      phoneNumberId: "pn-manual",
    });
    const manual = gatewayFor("obk_test_typed_by_hand");
    const enabled = await enableUatisWebhook(deps(), admin(), undefined);
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    expect(manual.webhooks.has(enabled.webhookId)).toBe(true);

    expect(await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) })).toEqual({ ok: true });
    expect(manual.webhooks.has(enabled.webhookId)).toBe(false);
    expect(revoked("obk_test_typed_by_hand")).toBe(0);
  });
});

describe("disconnect and the webhook buttons (FR-263)", () => {
  test("Desconectar revokes the Connect key, then removes the connection", async () => {
    const t = token();
    nextToken = () => t;
    await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) });
    expect(await disconnectWhatsApp(deps(), admin(), undefined)).toEqual({ disconnected: true });
    expect(revoked(t.apiKey)).toBe(1);
    expect(await row()).toBeUndefined();
  });

  test("a failed revoke does not block the disconnect", async () => {
    const t = token();
    nextToken = () => t;
    await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) });
    gatewayFor(t.apiKey).failNext("disconnectConnect", GatewayError.timeout());
    expect(await disconnectWhatsApp(deps(), admin(), undefined)).toEqual({ disconnected: true });
    expect(await row()).toBeUndefined();
  });

  test("a manual connection is not revoked on disconnect", async () => {
    await connectWhatsApp(deps(), admin(), {
      baseUrl: "https://uatis.example.test",
      apiKey: "obk_test_manual_2",
      phoneNumberId: "pn-manual",
    });
    await disconnectWhatsApp(deps(), admin(), undefined);
    expect(revoked("obk_test_manual_2")).toBe(0);
  });

  test("Ativar and Desativar webhook refuse a Connect connection; the status hides deliveries", async () => {
    await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) });
    expect(await enableUatisWebhook(deps(), admin(), undefined)).toEqual({
      ok: false,
      error: CONNECT_OWNS_WEBHOOK_ERROR,
    });
    expect(await disableUatisWebhook(deps(), admin(), undefined)).toEqual({
      ok: false,
      error: CONNECT_OWNS_WEBHOOK_ERROR,
    });
    const status = await getUatisWebhookStatus(deps(), admin(), undefined);
    expect(status).toMatchObject({ state: "active", viaConnect: true, deliveries: null, deliveriesError: null });
  });

  test("typing a new key under Avançado clears the Connect mark", async () => {
    await completeUatisConnect(deps(), admin(), { code: "c".repeat(20) });
    await connectWhatsApp(deps(), admin(), {
      baseUrl: "https://uatis.example.test",
      apiKey: "obk_test_typed_after_connect",
      phoneNumberId: "pn-manual",
    });
    expect((await row())?.uatis_connect_key_id).toBeNull();
  });
});
