// covers FR-255
import { describe, expect, test } from "bun:test";

import { safeNextPath } from "./next-path";

describe("safeNextPath", () => {
  test("keeps the approval page and its query", () => {
    expect(safeNextPath("/connect-printer?port=47813&state=abc")).toBe("/connect-printer?port=47813&state=abc");
  });

  test("anything else goes home", () => {
    for (const v of [
      undefined,
      "",
      "/settings",
      "//evil.test/connect-printer",
      "https://evil.test/connect-printer",
      "/\\evil.test/connect-printer",
      "/connect-printer/../settings",
      "javascript:alert(1)",
      `/connect-printer?${"x".repeat(1000)}`,
    ]) {
      expect(safeNextPath(v)).toBe("/messages");
    }
  });
});
