// covers ADR-047 (production refuses to start without its secrets)
import { describe, expect, test } from "bun:test";
import { TrackedDeferrer } from "@mt/jobs";

import { createApiServer } from "./server";

const quiet = { info() {}, warn() {}, error() {} };
const GOOD = {
  MT_ENV: "production",
  DATABASE_URL: "postgresql://app_service:x@127.0.0.1:1/postgres",
  MT_KEK: Buffer.alloc(32, 1).toString("base64"),
  MT_PUBLIC_URL: "https://api.marmitop.example",
  MT_INTERNAL_SECRET: "i".repeat(32),
  ANTHROPIC_API_KEY: "test-key",
};
const start = (env: Record<string, string | undefined>) =>
  createApiServer({ env, log: quiet, defer: new TrackedDeferrer(quiet) });

describe("createApiServer", () => {
  test("starts with every variable and serves /v1/health", async () => {
    const r = start(GOOD);
    if (!r.ok) throw new Error(r.missing.join(", "));
    expect((await r.server.app.request("/v1/health")).status).toBe(200);
  });

  test("production names each missing secret, all at once", () => {
    expect(start({ ...GOOD, MT_INTERNAL_SECRET: undefined, ANTHROPIC_API_KEY: " " })).toEqual({
      ok: false,
      missing: ["MT_INTERNAL_SECRET", "ANTHROPIC_API_KEY"],
    });
  });

  test("an unset MT_ENV counts as production", () => {
    expect(start({ ...GOOD, MT_ENV: undefined, ANTHROPIC_API_KEY: undefined })).toMatchObject({ ok: false });
  });

  test("production refuses a fake gateway", () => {
    expect(start({ ...GOOD, MT_UATIS_FAKE: "1" })).toEqual({ ok: false, missing: ["MT_UATIS_FAKE"] });
  });

  test("development starts without the two secrets", () => {
    expect(start({ ...GOOD, MT_ENV: "development", MT_INTERNAL_SECRET: "", ANTHROPIC_API_KEY: "" }).ok).toBe(true);
  });
});
