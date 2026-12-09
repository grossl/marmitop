// packages/http/src/adapters/uatis-connect.ts
//
// "Conectar com Uatis" (ADR-046, FR-260, FR-261; backend-uatis ADR-012). Marmitop is a registered
// app in Uatis. The admin approves in the Uatis dashboard; this client builds the URL that sends
// them there and trades the one-time code for the restaurant's key and webhook secret.
//
//   GET  <dashboard>/connect?client_id&redirect_uri&state&webhook_url   the consent page
//   POST <api>/v1/connect/token { client_id, client_secret, code }       200 { organization_id,
//        organization_address, api_key, api_key_id, webhook_id, webhook_secret }, or 401
//
// The client secret and the returned secrets are never logged (NFR-011). Every call goes through
// `safeFetch` (SSRF guard, 10 s timeout, no redirects).

import { GatewayError } from "@mt/core";

import type { SafeFetch } from "./safe-fetch";

export interface UatisConnectConfig {
  /** `UATIS_CONNECT_URL`: the Uatis dashboard origin. */
  readonly dashboardUrl: string;
  /** `UATIS_API_URL`: the Uatis API origin. Becomes the restaurant's `base_url`. */
  readonly apiUrl: string;
  /** `UATIS_CLIENT_ID`. */
  readonly clientId: string;
  /** `UATIS_CLIENT_SECRET`. Never logged, never sent to the browser. */
  readonly clientSecret: string;
}

/** What `POST /v1/connect/token` returns, once. */
export interface UatisConnectToken {
  readonly organizationId: string;
  /** The approved line: its `phone_number_id`, the address Marmitop sends from. */
  readonly organizationAddress: string;
  /** A `member` key. Returned once. */
  readonly apiKey: string;
  readonly apiKeyId: string;
  readonly webhookId: string;
  /** Signs the push webhook. Returned once. */
  readonly webhookSecret: string;
}

export interface UatisConnectAuthorizeInput {
  readonly redirectUri: string;
  readonly state: string;
  readonly webhookUrl: string;
}

/** The port the services use (ADR-001: every external dependency is injectable). */
export interface UatisConnectClient {
  /** The Uatis API origin, stored as the restaurant's `base_url`. */
  readonly apiUrl: string;
  authorizeUrl(input: UatisConnectAuthorizeInput): string;
  /** Throws GatewayError on any failure; a used, expired, or wrong code is HTTP 401. */
  exchangeCode(code: string): Promise<UatisConnectToken>;
}

function trimOrigin(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

/** The Uatis consent page for this app. Pure, so tests and the route share it. */
export function uatisConnectUrl(
  config: Pick<UatisConnectConfig, "dashboardUrl" | "clientId">,
  input: UatisConnectAuthorizeInput,
): string {
  const url = new URL("/connect", `${trimOrigin(config.dashboardUrl)}/`);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("webhook_url", input.webhookUrl);
  return url.toString();
}

/** Reads the token answer. Anything short of every field is unreadable: nothing is saved. */
export function parseUatisConnectToken(raw: unknown): UatisConnectToken {
  if (
    !isRecord(raw) ||
    !nonEmpty(raw.organization_id) ||
    !nonEmpty(raw.organization_address) ||
    !nonEmpty(raw.api_key) ||
    !nonEmpty(raw.api_key_id) ||
    !nonEmpty(raw.webhook_id) ||
    !nonEmpty(raw.webhook_secret)
  ) {
    throw GatewayError.network();
  }
  return {
    organizationId: raw.organization_id,
    organizationAddress: raw.organization_address,
    apiKey: raw.api_key,
    apiKeyId: raw.api_key_id,
    webhookId: raw.webhook_id,
    webhookSecret: raw.webhook_secret,
  };
}

export class HttpUatisConnectClient implements UatisConnectClient {
  readonly apiUrl: string;
  private readonly config: UatisConnectConfig;
  private readonly fetch: SafeFetch;

  constructor(config: UatisConnectConfig, fetch: SafeFetch) {
    this.config = config;
    this.apiUrl = trimOrigin(config.apiUrl);
    this.fetch = fetch;
  }

  authorizeUrl(input: UatisConnectAuthorizeInput): string {
    return uatisConnectUrl(this.config, input);
  }

  async exchangeCode(code: string): Promise<UatisConnectToken> {
    const res = await this.fetch({
      method: "POST",
      url: `${this.apiUrl}/v1/connect/token`,
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": "Marmitop/1" },
      body: JSON.stringify({ client_id: this.config.clientId, client_secret: this.config.clientSecret, code }),
    });
    if (res.status < 200 || res.status >= 300) throw GatewayError.http(res.status);
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw GatewayError.network();
    }
    return parseUatisConnectToken(parsed);
  }
}
