#!/usr/bin/env bun
// scripts/provision/setup-production.ts
//
// Production setup of the database, Vault, the Vercel variables, and the Uatis app row
// (11.operations.md "First production deploy"). The operator runs it from a trusted shell:
//
//   bun scripts/provision/setup-production.ts --check   read only: tools, sign-ins, projects
//   bun scripts/provision/setup-production.ts           asks for two values, then does the setup
//
// It asks for the owner connection string (Supabase → Connect → Session pooler) and the Anthropic
// key, hidden. It generates the other secrets once and keeps them in SECRETS_FILE (mode 600), so a
// second run reuses them. A new MT_KEK would make every stored secret unreadable: copy the file to
// a password manager, then delete it. No value is printed, and none goes on a command line.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

import { createDb, type Db } from "../../packages/db/src/client";
import { runMigrations } from "../../packages/db/src/migrate";

export const TARGET = {
  vercelScope: "koala-ninja",
  apiProject: "marmitop-api",
  dashboardProject: "marmitop",
  supabaseRef: "cmvuzldmiapnsgwefrst",
  uatisSupabaseRef: "swkpoboeizfjciubegge",
  apiUrl: "https://marmitop-api.vercel.app",
  dashboardUrl: "https://marmitop.vercel.app",
  uatisDashboardUrl: "https://uatis.com.br",
  uatisApiUrl: "https://uatis-api.vercel.app",
} as const;

const SECRETS_FILE = join(homedir(), ".marmitop", "production-secrets.json");
const PROVISION_SQL = join(import.meta.dir, "production.sql");

export interface Secrets {
  readonly MT_KEK: string;
  readonly MT_INTERNAL_SECRET: string;
  readonly APP_SERVICE_PASSWORD: string;
  readonly UATIS_CLIENT_SECRET: string;
}

export function generateSecrets(): Secrets {
  return {
    MT_KEK: randomBytes(32).toString("base64"),
    MT_INTERNAL_SECRET: randomBytes(32).toString("hex"),
    APP_SERVICE_PASSWORD: randomBytes(32).toString("hex"),
    UATIS_CLIENT_SECRET: randomBytes(32).toString("hex"),
  };
}

/** The apps' URL: the same pooler, transaction mode, as app_service. Refuses another project's URL. */
export function appDatabaseUrl(ownerUrl: string, password: string, ref: string = TARGET.supabaseRef): string {
  const url = new URL(ownerUrl);
  if (url.username !== `postgres.${ref}` || !url.hostname.endsWith(".pooler.supabase.com")) {
    throw new Error(`expected the Session pooler string of project ${ref} (user postgres.${ref})`);
  }
  url.username = `app_service.${ref}`;
  url.password = password;
  url.port = "6543";
  url.search = "?sslmode=require";
  return url.toString();
}

/** production.sql with the password in place. Hex only, so it needs no quoting. */
export function provisionSql(template: string, password: string): string {
  if (!/^[0-9a-f]{32,}$/.test(password)) throw new Error("the app_service password must be hex");
  // The first line that compares the placeholder with itself is the "did you edit it" guard.
  return template.replace("if 'CHANGE_ME' = 'CHANGE_ME' then", "if false then").replaceAll("CHANGE_ME", password);
}

export function uatisAppSql(clientSecret: string): string {
  const hash = createHash("sha256").update(clientSecret, "utf8").digest("hex");
  return `insert into public.connect_apps (client_id, name, client_secret_hash, redirect_uris, webhook_url_prefixes)
values ('marmitop', 'Marmitop', '${hash}',
        array['${TARGET.dashboardUrl}/api/uatis/callback'], array['${TARGET.apiUrl}/v1/webhooks/uatis/'])
on conflict (client_id) do update
  set client_secret_hash = excluded.client_secret_hash, redirect_uris = excluded.redirect_uris,
      webhook_url_prefixes = excluded.webhook_url_prefixes
returning client_id;`;
}

export async function setVaultEntry(db: Db, name: string, value: string): Promise<void> {
  const [found] = await db<{ id: string }[]>`select id from vault.secrets where name = ${name}`;
  if (found) await db`select vault.update_secret(${found.id}::uuid, ${value})`;
  else await db`select vault.create_secret(${value}, ${name})`;
}

function run(cmd: string[], stdin?: string): string {
  const p = Bun.spawnSync(cmd, {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (p.exitCode !== 0)
    throw new Error(`${cmd.slice(0, 4).join(" ")} failed: ${p.stderr.toString().trim().slice(-400)}`);
  return p.stdout.toString();
}

function setVercelEnv(project: string, name: string, value: string, secret: boolean): void {
  run(
    [
      "vercel",
      "env",
      "add",
      name,
      "--environment",
      "production",
      secret ? "--sensitive" : "--no-sensitive",
      "--force",
      "--yes",
      "--project",
      project,
      "--scope",
      TARGET.vercelScope,
    ],
    value,
  );
  console.log(`  ${project}: ${name}`);
}

async function askHidden(question: string): Promise<string> {
  const muted = new Writable({ write: (_chunk, _enc, done) => done() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  process.stdout.write(question);
  const answer = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return answer.trim();
}

function loadSecrets(): Secrets {
  if (existsSync(SECRETS_FILE)) {
    console.log(`Reusing the secrets in ${SECRETS_FILE}`);
    return JSON.parse(readFileSync(SECRETS_FILE, "utf8")) as Secrets;
  }
  const existing = run([
    "vercel",
    "env",
    "ls",
    "production",
    "--project",
    TARGET.apiProject,
    "--scope",
    TARGET.vercelScope,
  ]);
  if (/\bMT_KEK\b/.test(existing)) {
    throw new Error(
      `MT_KEK is already set in Vercel but ${SECRETS_FILE} is missing. Restore the file from your password manager.`,
    );
  }
  const secrets = generateSecrets();
  mkdirSync(dirname(SECRETS_FILE), { recursive: true });
  writeFileSync(SECRETS_FILE, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  chmodSync(SECRETS_FILE, 0o600);
  console.log(`Generated the secrets into ${SECRETS_FILE}`);
  return secrets;
}

function publishableKey(): string {
  const raw = run(["supabase", "projects", "api-keys", "--project-ref", TARGET.supabaseRef, "--output", "json"]);
  const parsed = JSON.parse(raw) as { keys?: unknown } | unknown[];
  const keys = (Array.isArray(parsed) ? parsed : (parsed.keys ?? [])) as {
    name?: string;
    type?: string;
    api_key?: string;
  }[];
  const key = keys.find((k) => k.type === "publishable") ?? keys.find((k) => k.name === "anon");
  if (!key?.api_key) throw new Error("no publishable or anon key found for the Supabase project");
  return key.api_key;
}

function check(): void {
  for (const project of [TARGET.apiProject, TARGET.dashboardProject]) {
    run(["vercel", "env", "ls", "production", "--project", project, "--scope", TARGET.vercelScope]);
    console.log(`ok  Vercel project ${project}`);
  }
  publishableKey();
  console.log(`ok  Supabase project ${TARGET.supabaseRef}`);
  const q = run([
    "supabase",
    "db",
    "query",
    "--linked",
    "--project-ref",
    TARGET.uatisSupabaseRef,
    "select count(*) from public.connect_apps",
  ]);
  if (!q) throw new Error("no answer from the Uatis database");
  console.log(`ok  Uatis project ${TARGET.uatisSupabaseRef}`);
}

async function main(): Promise<void> {
  check();
  if (process.argv.includes("--check")) return;

  const ownerUrl = await askHidden(
    "Owner connection string (Supabase → Connect → Session pooler, with the password): ",
  );
  appDatabaseUrl(ownerUrl, "0".repeat(32)); // refuse a wrong string before anything changes
  const anthropicKey = await askHidden("Anthropic API key: ");
  if (anthropicKey === "") throw new Error("the Anthropic API key is empty");
  const secrets = loadSecrets();
  const databaseUrl = appDatabaseUrl(ownerUrl, secrets.APP_SERVICE_PASSWORD);

  console.log("\n1. Migrations");
  const migrated = await runMigrations(ownerUrl);
  if (migrated.drifted.length > 0) throw new Error(`checksum drift: ${migrated.drifted.join(", ")}`);
  console.log(`  ${migrated.applied.length} applied, ${migrated.skipped.length} already there`);

  console.log("\n2. app_service, Realtime, Vault");
  const db = createDb(ownerUrl, { max: 1 });
  try {
    const results = (await db
      .unsafe(provisionSql(readFileSync(PROVISION_SQL, "utf8"), secrets.APP_SERVICE_PASSWORD))
      .simple()) as unknown as unknown[];
    const checks = results.at(-1) as { check: string; ok: boolean }[];
    for (const c of checks) console.log(`  ${c.ok ? "ok " : "NOT OK"} ${c.check}`);
    if (checks.length === 0 || checks.some((c) => !c.ok)) throw new Error("a provisioning check failed (see above)");
    await setVaultEntry(db, "mt_job_drain_url", `${TARGET.apiUrl}/internal/jobs/drain`);
    await setVaultEntry(db, "mt_internal_secret", secrets.MT_INTERNAL_SECRET);
    console.log("  Vault entries set");
  } finally {
    await db.end({ timeout: 5 });
  }

  console.log("\n3. Uatis app row");
  run([
    "supabase",
    "db",
    "query",
    "--linked",
    "--project-ref",
    TARGET.uatisSupabaseRef,
    uatisAppSql(secrets.UATIS_CLIENT_SECRET),
  ]);
  console.log("  marmitop registered");

  console.log("\n4. Vercel variables (production)");
  const supabaseUrl = `https://${TARGET.supabaseRef}.supabase.co`;
  for (const project of [TARGET.apiProject, TARGET.dashboardProject]) {
    setVercelEnv(project, "MT_ENV", "production", false);
    setVercelEnv(project, "SUPABASE_URL", supabaseUrl, false);
    setVercelEnv(project, "MT_PUBLIC_URL", TARGET.apiUrl, false);
    setVercelEnv(project, "DATABASE_URL", databaseUrl, true);
    setVercelEnv(project, "MT_KEK", secrets.MT_KEK, true);
    setVercelEnv(project, "MT_INTERNAL_SECRET", secrets.MT_INTERNAL_SECRET, true);
  }
  setVercelEnv(TARGET.apiProject, "ANTHROPIC_API_KEY", anthropicKey, true);
  setVercelEnv(TARGET.apiProject, "MT_DASHBOARD_URL", TARGET.dashboardUrl, false);
  const dash = TARGET.dashboardProject;
  setVercelEnv(dash, "NEXT_PUBLIC_SUPABASE_URL", supabaseUrl, false);
  setVercelEnv(dash, "NEXT_PUBLIC_SUPABASE_ANON_KEY", publishableKey(), false);
  setVercelEnv(dash, "UATIS_CONNECT_URL", TARGET.uatisDashboardUrl, false);
  setVercelEnv(dash, "UATIS_API_URL", TARGET.uatisApiUrl, false);
  setVercelEnv(dash, "UATIS_CLIENT_ID", "marmitop", false);
  setVercelEnv(dash, "UATIS_CLIENT_SECRET", secrets.UATIS_CLIENT_SECRET, true);

  console.log(`\nDone. Copy ${SECRETS_FILE} to your password manager, then redeploy both Vercel projects.`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`\nStopped: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
