// Runs the built Vercel function under Node, as Vercel does (ADR-047). Needs no database.
//
//   bun run --cwd apps/api build:vercel && node apps/api/scripts/smoke-vercel.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const bundle = new URL("../.vercel/output/functions/index.func/index.mjs", import.meta.url);
const GOOD = {
  MT_ENV: "production",
  DATABASE_URL: "postgresql://app_service:x@127.0.0.1:1/postgres",
  MT_KEK: Buffer.alloc(32, 1).toString("base64"),
  MT_PUBLIC_URL: "https://api.marmitop.example",
  MT_INTERNAL_SECRET: "smoke-internal-secret-0123456789abcdef",
  ANTHROPIC_API_KEY: "smoke-key",
};

if (process.argv[2] === "load") {
  await import(bundle.href);
  process.exit(0);
}

// 1. A bad configuration stops the load and names the variable.
for (const [name, value] of [
  ["ANTHROPIC_API_KEY", ""],
  ["MT_INTERNAL_SECRET", ""],
  ["MT_UATIS_FAKE", "1"],
]) {
  const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "load"], {
    env: { PATH: process.env.PATH, ...GOOD, [name]: value },
    encoding: "utf8",
  });
  assert.notEqual(run.status, 0, `the api started with ${name}=${JSON.stringify(value)}`);
  assert.match(run.stderr, new RegExp(`invalid configuration.*${name}`));
}

// 2. A good one serves requests through the Node (req, res) handler.
Object.assign(process.env, GOOD);
const { default: handler } = await import(bundle.href);
const server = createServer(handler);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const status = async (path, init) => (await fetch(base + path, init)).status;

assert.equal(await status("/v1/health"), 200);
assert.equal(await status("/nope"), 404);
assert.equal(await status("/internal/jobs/drain", { method: "POST" }), 404);
const run = (secret) =>
  status("/internal/jobs/run", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Mt-Internal-Secret": secret },
    body: JSON.stringify({ queue: "not_a_queue", msgId: 1 }),
  });
assert.equal(await run("wrong"), 404);
assert.equal(await run(GOOD.MT_INTERNAL_SECRET), 422); // the body was read and checked

console.log("vercel bundle ok");
process.exit(0);
