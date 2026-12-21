// covers ADR-047 (scripts/provision/setup-production.ts: the pure parts)
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  appDatabaseUrl,
  generateSecrets,
  provisionSql,
  uatisAppSql,
} from "../../../scripts/provision/setup-production";

const OWNER = "postgresql://postgres.abc:p%40ss@aws-0-sa-east-1.pooler.supabase.com:5432/postgres";
const template = readFileSync(join(import.meta.dir, "../../../scripts/provision/production.sql"), "utf8");

describe("setup-production", () => {
  test("the apps connect as app_service through the transaction pooler", () => {
    expect(appDatabaseUrl(OWNER, "f00d", "abc")).toBe(
      "postgresql://app_service.abc:f00d@aws-0-sa-east-1.pooler.supabase.com:6543/postgres?sslmode=require",
    );
  });

  test("refuses another project's string and a direct connection", () => {
    expect(() => appDatabaseUrl(OWNER, "f00d", "other")).toThrow("Session pooler");
    expect(() => appDatabaseUrl("postgresql://postgres:x@db.abc.supabase.co:5432/postgres", "f00d", "abc")).toThrow();
  });

  test("the provisioning SQL has the password, no placeholder, and no guard", () => {
    const password = generateSecrets().APP_SERVICE_PASSWORD;
    const sql = provisionSql(template, password);
    expect(sql).toContain(`alter role app_service with login password '${password}'`);
    expect(sql).toContain("if false then");
    expect(sql).not.toContain("CHANGE_ME'");
    expect(() => provisionSql(template, "x'; drop")).toThrow();
  });

  test("the Uatis row holds the hash, never the secret", () => {
    expect(uatisAppSql("top-secret")).not.toContain("top-secret");
    expect(uatisAppSql("top-secret")).toMatch(/'[0-9a-f]{64}'/);
  });
});
