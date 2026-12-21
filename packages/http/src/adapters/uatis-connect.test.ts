// covers FR-260, FR-261, FR-263 (ADR-046)
import { describe, expect, test } from "bun:test";
import { GatewayError } from "@mt/core";

import { readUatisConnectConfig } from "../config";
import type { SafeRequest, SafeResponse } from "./safe-fetch";
import { HttpUatisConnectClient, parseUatisConnectToken, uatisConnectUrl } from "./uatis-connect";
import { UatisGateway } from "./uatis-gateway";

const CONFIG = {
  dashboardUrl: "http://localhost:3300/",
  apiUrl: "http://localhost:3301/v1/",
  clientId: "marmitop",
  clientSecret: "mt_dev_connect_secret_0123456789",
};

const TOKEN = {
  organization_id: "11111111-1111-4111-8111-111111111111",
  organization_address: "123456789012345",
  api_key: "obk_test_connect_key",
  api_key_id: "22222222-2222-4222-8222-222222222222",
  webhook_id: "33333333-3333-4333-8333-333333333333",
  webhook_secret: "whsec_connect_secret",
};

function stubFetch(answer: SafeResponse) {
  const calls: SafeRequest[] = [];
  const fetch = async (req: SafeRequest) => {
    calls.push(req);
    return answer;
  };
  return { fetch, calls };
}

describe("uatisConnectUrl", () => {
  test("points at the dashboard's /connect with the four parameters", () => {
    const url = new URL(
      uatisConnectUrl(CONFIG, {
        redirectUri: "http://localhost:3100/api/uatis/callback",
        state: "state-0123456789abcdef",
        webhookUrl: "http://localhost:3101/v1/webhooks/uatis/r1",
      }),
    );
    expect(url.origin + url.pathname).toBe("http://localhost:3300/connect");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "marmitop",
      redirect_uri: "http://localhost:3100/api/uatis/callback",
      state: "state-0123456789abcdef",
      webhook_url: "http://localhost:3101/v1/webhooks/uatis/r1",
    });
    expect(url.toString()).not.toContain(CONFIG.clientSecret);
  });
});

describe("HttpUatisConnectClient.exchangeCode", () => {
  test("posts the client credentials and the code to /v1/connect/token and maps the answer", async () => {
    const { fetch, calls } = stubFetch({ status: 200, headers: {}, body: JSON.stringify(TOKEN) });
    const client = new HttpUatisConnectClient(CONFIG, fetch);
    expect(client.apiUrl).toBe("http://localhost:3301");
    const token = await client.exchangeCode("code-0123456789abcdef");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("http://localhost:3301/v1/connect/token");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      client_id: "marmitop",
      client_secret: CONFIG.clientSecret,
      code: "code-0123456789abcdef",
    });
    expect(token).toEqual({
      organizationId: TOKEN.organization_id,
      organizationAddress: TOKEN.organization_address,
      apiKey: TOKEN.api_key,
      apiKeyId: TOKEN.api_key_id,
      webhookId: TOKEN.webhook_id,
      webhookSecret: TOKEN.webhook_secret,
    });
  });

  test("a used or wrong code (401) is a GatewayError, never a partial token", async () => {
    const { fetch } = stubFetch({ status: 401, headers: {}, body: '{"error":{"code":"unauthorized"}}' });
    const error = await new HttpUatisConnectClient(CONFIG, fetch).exchangeCode("x".repeat(20)).catch((e) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).failure).toMatchObject({ kind: "http", status: 401 });
  });

  test("an answer without every field is unreadable", () => {
    const { webhook_secret: _omit, ...partial } = TOKEN;
    expect(() => parseUatisConnectToken(partial)).toThrow(GatewayError);
    expect(() => parseUatisConnectToken("nope")).toThrow(GatewayError);
  });
});

describe("UatisGateway.disconnectConnect", () => {
  test("DELETE /v1/connect with the key; 204 is revoked", async () => {
    const { fetch, calls } = stubFetch({ status: 204, headers: {}, body: "" });
    const gateway = new UatisGateway({ baseUrl: "http://localhost:3301", apiKey: "obk_k", fetch });
    expect(await gateway.disconnectConnect()).toEqual({ revoked: true });
    expect(calls[0]).toMatchObject({ method: "DELETE", url: "http://localhost:3301/v1/connect" });
    expect(calls[0]?.headers?.authorization).toBe("Bearer obk_k");
  });

  test("404 (a key Connect did not make) is not revoked, not an error", async () => {
    const { fetch } = stubFetch({ status: 404, headers: {}, body: '{"error":{"code":"not_found"}}' });
    const gateway = new UatisGateway({ baseUrl: "http://localhost:3301", apiKey: "obk_k", fetch });
    expect(await gateway.disconnectConnect()).toEqual({ revoked: false });
  });
});

describe("readUatisConnectConfig", () => {
  const env = {
    UATIS_CONNECT_URL: "http://localhost:3300",
    UATIS_API_URL: "http://localhost:3301",
    UATIS_CLIENT_ID: "marmitop",
    UATIS_CLIENT_SECRET: "s".repeat(20),
  };
  test("all four variables give a config", () => {
    expect(readUatisConnectConfig(env)).toEqual({
      dashboardUrl: "http://localhost:3300",
      apiUrl: "http://localhost:3301",
      clientId: "marmitop",
      clientSecret: "s".repeat(20),
    });
  });
  test("a missing variable or a bad URL turns the feature off", () => {
    expect(readUatisConnectConfig({ ...env, UATIS_CLIENT_SECRET: "" })).toBeUndefined();
    expect(readUatisConnectConfig({ ...env, UATIS_API_URL: "not a url" })).toBeUndefined();
    expect(readUatisConnectConfig({})).toBeUndefined();
  });
});
