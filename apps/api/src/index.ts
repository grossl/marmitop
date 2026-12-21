// apps/api local entry: serves the api with Bun on PORT (3101). Production runs vercel.ts (ADR-047).

import { TrackedDeferrer } from "@mt/jobs";

import { createApiLogger } from "./http/logger";
import { createApiServer } from "./server";

const log = createApiLogger(process.env.MT_LOG_LEVEL);
const defer = new TrackedDeferrer(log);
const result = createApiServer({ env: process.env, log, defer });
if (!result.ok) {
  log.error("api cannot start: missing or invalid configuration", { variables: result.missing });
  process.exit(1);
}
const { app, deps, runtime } = result.server;

const port = Number(process.env.PORT ?? 3101);
const server = Bun.serve({ port, fetch: app.fetch });
log.info("api listening", { port: server.port });

async function shutdown(signal: string) {
  log.info("api stopping", { signal });
  await server.stop();
  // Abort running jobs (an AI turn retries in 5 s), then wait for deferred tasks.
  await runtime.stop();
  await defer.idle();
  await deps.db.end({ timeout: 5 });
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
