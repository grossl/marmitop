// packages/http/src/config.ts
//
// Server configuration from the environment (04.architecture.md "Configuration").
// Never throws and never echoes a value: a missing or malformed variable is
// reported by name, so the dashboard can render a setup notice (NFR-011).

import { checkPublicBaseUrl, parseKek } from "@mt/core";

import type { UatisConnectConfig } from "./adapters/uatis-connect";

export type MtEnv = "development" | "test" | "production";

export interface ServerConfig {
  readonly databaseUrl: string;
  /** `MT_KEK`, 32 bytes (ADR-012). */
  readonly kek: Uint8Array;
  /** `MT_KEK_VERSION`, default 1. Stamped on new `secrets` rows; rotation increments it (07.security.md). */
  readonly kekVersion: number;
  /** `MT_KEK_PREVIOUS`, only during a KEK rotation. Its version is `kekVersion - 1`. */
  readonly kekPrevious: Uint8Array | undefined;
  /** `MT_UATIS_FAKE=1` selects `FakeGateway` (ADR-017). Refused when `MT_ENV` is production. */
  readonly uatisFake: boolean;
  /** `MT_WEBNF_FAKE=1` selects `FakeInvoiceGateway` (ADR-017). Refused when `MT_ENV` is production. */
  readonly webnfFake: boolean;
  readonly env: MtEnv;
  /**
   * `MT_ALLOW_PRIVATE_HOSTS=1`: the SSRF guard allows `http:` and private hosts
   * (local development only, ADR-017 #5). Refused when `MT_ENV` is production.
   */
  readonly allowPrivateHosts: boolean;
  /**
   * `MT_PUBLIC_URL`: the public base URL of apps/api. "Ativar webhook" registers the push webhook
   * there when it qualifies (FR-172): public https on port 443, or any http URL with
   * `MT_ALLOW_PRIVATE_HOSTS=1` (ADR-021, ADR-042).
   * Kept as given; `checkPublicBaseUrl` decides. Undefined when unset. Required in production
   * (ADR-041).
   */
  readonly publicUrl: string | undefined;
  /**
   * `UATIS_CONNECT_URL`, `UATIS_API_URL`, `UATIS_CLIENT_ID`, `UATIS_CLIENT_SECRET` (ADR-046).
   * Optional: undefined unless all four are set and both URLs parse. Then Settings hides
   * "Conectar com Uatis" and only the manual fields show.
   */
  readonly uatisConnect?: UatisConnectConfig | undefined;
  /** `MT_DASHBOARD_URL`: the public `https` origin of the dashboard, for the menu link (FR-267). Optional. */
  readonly dashboardUrl?: string | undefined;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: ServerConfig }
  | { readonly ok: false; readonly missing: readonly string[] };

type Env = Readonly<Record<string, string | undefined>>;

function tryKek(value: string | undefined): Uint8Array | undefined {
  if (!value) return undefined;
  try {
    return parseKek(value);
  } catch {
    return undefined;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** An `https` origin with no path, user info, query, or fragment. Undefined when it does not qualify. */
function httpsOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    const bare =
      url.pathname === "/" && url.search === "" && url.hash === "" && url.username === "" && url.password === "";
    return url.protocol === "https:" && bare ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** ADR-046: all four variables, or none. Never echoes a value. */
export function readUatisConnectConfig(env_: Env): UatisConnectConfig | undefined {
  const dashboardUrl = env_.UATIS_CONNECT_URL?.trim();
  const apiUrl = env_.UATIS_API_URL?.trim();
  const clientId = env_.UATIS_CLIENT_ID?.trim();
  const clientSecret = env_.UATIS_CLIENT_SECRET?.trim();
  if (!dashboardUrl || !apiUrl || !clientId || !clientSecret) return undefined;
  if (!isHttpUrl(dashboardUrl) || !isHttpUrl(apiUrl)) return undefined;
  return { dashboardUrl, apiUrl, clientId, clientSecret };
}

function readEnvName(value: string | undefined): MtEnv {
  return value === "development" || value === "test" ? value : "production";
}

export function readServerConfig(env_: Env = process.env): ConfigResult {
  const missing: string[] = [];
  const databaseUrl = env_.DATABASE_URL;
  if (!databaseUrl) missing.push("DATABASE_URL");
  const kek = tryKek(env_.MT_KEK);
  if (!kek) missing.push("MT_KEK");
  const kekPrevious = tryKek(env_.MT_KEK_PREVIOUS);
  if (env_.MT_KEK_PREVIOUS && !kekPrevious) missing.push("MT_KEK_PREVIOUS");
  const kekVersion = env_.MT_KEK_VERSION === undefined || env_.MT_KEK_VERSION === "" ? 1 : Number(env_.MT_KEK_VERSION);
  if (!Number.isInteger(kekVersion) || kekVersion < 1 || kekVersion > 32767) missing.push("MT_KEK_VERSION");
  if (kekPrevious && kekVersion < 2) missing.push("MT_KEK_VERSION");
  const env = readEnvName(env_.MT_ENV);
  const allowPrivateHosts = env_.MT_ALLOW_PRIVATE_HOSTS === "1";
  if (allowPrivateHosts && env === "production") missing.push("MT_ALLOW_PRIVATE_HOSTS");
  // 11.operations.md: the fake gateways must be unset in production, or sends and
  // invoices would quietly go nowhere.
  const uatisFake = env_.MT_UATIS_FAKE === "1";
  if (uatisFake && env === "production") missing.push("MT_UATIS_FAKE");
  const webnfFake = env_.MT_WEBNF_FAKE === "1";
  if (webnfFake && env === "production") missing.push("MT_WEBNF_FAKE");
  const publicUrl = env_.MT_PUBLIC_URL?.trim() || undefined;
  if (env === "production" && !checkPublicBaseUrl(publicUrl).ok) {
    missing.push("MT_PUBLIC_URL");
  }
  const dashboardValue = env_.MT_DASHBOARD_URL?.trim();
  const dashboardUrl = dashboardValue ? httpsOrigin(dashboardValue) : undefined;
  // A wrong value would send customers a broken link, so it stops the start.
  if (dashboardValue && dashboardUrl === undefined) missing.push("MT_DASHBOARD_URL");
  if (missing.length > 0 || !databaseUrl || !kek) return { ok: false, missing };

  return {
    ok: true,
    config: {
      databaseUrl,
      kek,
      kekVersion,
      kekPrevious,
      uatisFake,
      webnfFake,
      env,
      allowPrivateHosts,
      publicUrl,
      uatisConnect: readUatisConnectConfig(env_),
      dashboardUrl,
    },
  };
}
