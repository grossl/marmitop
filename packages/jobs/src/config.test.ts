// covers ADR-045 (internal secret and concurrency settings)
import { describe, expect, test } from "bun:test";

import { DEFAULT_DRAIN_DEADLINE_MS, readJobsConfig } from "./config";

const SECRET = "s".repeat(32);

describe("readJobsConfig", () => {
  test("defaults: no secret, concurrency 4", () => {
    expect(readJobsConfig({})).toEqual({
      ok: true,
      config: { internalSecret: null, concurrency: 4, drainDeadlineMs: DEFAULT_DRAIN_DEADLINE_MS },
    });
  });

  test("reads and trims the secret", () => {
    const r = readJobsConfig({ MT_INTERNAL_SECRET: ` ${SECRET} `, MT_JOBS_CONCURRENCY: "8" });
    expect(r).toMatchObject({ ok: true, config: { internalSecret: SECRET, concurrency: 8 } });
  });

  test("production refuses a missing secret (ADR-047)", () => {
    expect(readJobsConfig({}, { production: true })).toEqual({ ok: false, missing: ["MT_INTERNAL_SECRET"] });
    expect(readJobsConfig({ MT_INTERNAL_SECRET: SECRET }, { production: true }).ok).toBe(true);
  });

  test("refuses a short secret and a bad concurrency, naming only the variables", () => {
    expect(readJobsConfig({ MT_INTERNAL_SECRET: "short", MT_JOBS_CONCURRENCY: "0" })).toEqual({
      ok: false,
      missing: ["MT_INTERNAL_SECRET", "MT_JOBS_CONCURRENCY"],
    });
  });
});
