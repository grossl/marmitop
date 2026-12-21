// covers ADR-045 (dashboard kicks reach the api after commit)
import { describe, expect, test } from "bun:test";
import type { Kick } from "@mt/db";

import { readKickTarget, sendKicks } from "./kicks";

const target = { apiBaseUrl: "http://api.test/", secret: "s".repeat(32) };
const kick = (msgId: number, delaySeconds = 0): Kick => ({ queue: "mt_outbound_messages", msgId, delaySeconds });

function recorder(status = 202) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe("sendKicks", () => {
  test("posts each kick with the secret header", async () => {
    const { calls, fetchFn } = recorder();
    await sendKicks([kick(1), kick(2, 3)], target, { error: () => {} }, fetchFn);
    expect(calls.map((c) => c.url)).toEqual(["http://api.test/internal/jobs/run", "http://api.test/internal/jobs/run"]);
    expect(calls.map((c) => JSON.parse(String(c.init.body)))).toEqual([
      { queue: "mt_outbound_messages", msgId: 1, delaySeconds: 0 },
      { queue: "mt_outbound_messages", msgId: 2, delaySeconds: 3 },
    ]);
    expect((calls[0]?.init.headers as Record<string, string>)["X-Mt-Internal-Secret"]).toBe(target.secret);
  });

  test("skips long delays; logs refusals and failures without the secret", async () => {
    const errors: Record<string, unknown>[] = [];
    const log = { error: (_m: string, f: Record<string, unknown>) => errors.push(f) };
    const refused = recorder(404);
    await sendKicks([kick(1), kick(2, 60)], target, log, refused.fetchFn);
    expect(refused.calls).toHaveLength(1);
    const broken = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await sendKicks([kick(3)], target, log, broken);
    expect(errors).toEqual([
      { queue: "mt_outbound_messages", status: 404 },
      { queue: "mt_outbound_messages", error: "TypeError" },
    ]);
    expect(JSON.stringify(errors)).not.toContain(target.secret);
  });
});

describe("readKickTarget", () => {
  test("needs both the api URL and the secret", () => {
    expect(readKickTarget({ MT_PUBLIC_URL: "http://x", MT_INTERNAL_SECRET: "y" })).toEqual({
      apiBaseUrl: "http://x",
      secret: "y",
    });
    expect(readKickTarget({ MT_PUBLIC_URL: "http://x" })).toBeNull();
    expect(readKickTarget({ MT_INTERNAL_SECRET: "y" })).toBeNull();
  });
});
