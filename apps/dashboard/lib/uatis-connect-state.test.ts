// covers FR-260, FR-261 (ADR-046)
import { describe, expect, test } from "bun:test";

import {
  encodePendingConnect,
  matchPendingConnect,
  settingsResultPath,
  uatisConnectOutcomeText,
} from "./uatis-connect-state";

const STATE = "abcdefghijklmnopqrstuvwxyz012345";
const RAW = encodePendingConnect({ state: STATE, restaurantId: "r1" });

describe("matchPendingConnect", () => {
  test("the same state and restaurant match", () => {
    expect(matchPendingConnect(RAW, STATE, "r1")).toEqual({ state: STATE, restaurantId: "r1" });
  });
  test("no cookie, no state, another state, or another restaurant do not", () => {
    expect(matchPendingConnect(undefined, STATE, "r1")).toBeNull();
    expect(matchPendingConnect(RAW, null, "r1")).toBeNull();
    expect(matchPendingConnect(RAW, `${STATE.slice(0, -1)}X`, "r1")).toBeNull();
    expect(matchPendingConnect(RAW, STATE, "r2")).toBeNull();
  });
  test("a malformed or short cookie does not", () => {
    expect(matchPendingConnect("{", STATE, "r1")).toBeNull();
    expect(matchPendingConnect('{"state":1,"restaurantId":"r1"}', STATE, "r1")).toBeNull();
    expect(matchPendingConnect(encodePendingConnect({ state: "short", restaurantId: "r1" }), "short", "r1")).toBeNull();
  });
});

describe("outcome", () => {
  test("lands on the WhatsApp tab with a known result", () => {
    expect(settingsResultPath("denied")).toBe("/settings?tab=integrations&uatis=denied");
    expect(uatisConnectOutcomeText("connected")?.ok).toBe(true);
    expect(uatisConnectOutcomeText("expired")?.ok).toBe(false);
    expect(uatisConnectOutcomeText("toString")).toBeNull();
    expect(uatisConnectOutcomeText(undefined)).toBeNull();
  });
});
