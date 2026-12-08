// apps/api entry: reads the configuration, builds the service deps, serves on PORT (3101).
// A missing or forbidden variable stops the process with its name only (04.architecture.md
// "Configuration"); MT_ALLOW_PRIVATE_HOSTS with MT_ENV=production is refused (ADR-017 #5).

import { QUEUE_NAMES, queueMetrics, withoutContext } from "@mt/db";
import {
  createDbUatisInboundStore,
  createDbWebNfInboundStore,
  createPublicApiBackend,
  createServiceDeps,
  readServerConfig,
} from "@mt/http";
import {
  AnthropicAssistantModel,
  buildRegistry,
  createJobRuntime,
  PgmqQueueClient,
  readAiConfig,
  readJobsConfig,
  TrackedDeferrer,
} from "@mt/jobs";

import { createApp } from "./app";
import { isDrainStale, singleFlightDrain } from "./http/jobs";
import { createApiLogger } from "./http/logger";

const log = createApiLogger(process.env.MT_LOG_LEVEL);
const result = readServerConfig();
if (!result.ok) {
  log.error("api cannot start: missing or invalid configuration", { variables: result.missing });
  process.exit(1);
}
const config = result.config;
if (config.allowPrivateHosts)
  log.warn("MT_ALLOW_PRIVATE_HOSTS=1: the SSRF guard allows private hosts (development only)");

const jobsResult = readJobsConfig();
if (!jobsResult.ok) {
  log.error("api cannot start: missing or invalid configuration", { variables: jobsResult.missing });
  process.exit(1);
}
const jobsConfig = jobsResult.config;

const deps = createServiceDeps(config);

// ADR-045: the api runs the jobs its requests enqueue (kicks) and the pg_cron drains.
// With no ANTHROPIC_API_KEY the api leaves mt_ai_turns alone, so another runner (the worker)
// answers instead of failing and pausing the conversation. Never log ai.apiKey.
const ai = readAiConfig();
const model = ai.apiKey === null ? null : AnthropicAssistantModel.fromConfig({ ...ai, apiKey: ai.apiKey });
const defer = new TrackedDeferrer(log);
const runtime = createJobRuntime({
  client: new PgmqQueueClient(deps.db, deps.contextOptions),
  registry: buildRegistry(deps, log, model),
  defer,
  log,
  concurrency: jobsConfig.concurrency,
});
const startedAt = Date.now();
let lastDrainAt: number | null = null;
const startDrain = singleFlightDrain(
  (o) => runtime.drain(o),
  (task) => defer.defer(task),
  (r) => {
    if (r.processed > 0 || r.failedQueues.length > 0) log.info("drain finished", { ...r });
  },
  () => {
    lastDrainAt = Date.now();
  },
);
async function jobsHealth() {
  const queues = await withoutContext(
    deps.db,
    (tx) => Promise.all(QUEUE_NAMES.map((q) => queueMetrics(tx, q))),
    "app_service",
  );
  return {
    ai: model !== null,
    lastDrainAt: lastDrainAt === null ? null : new Date(lastDrainAt).toISOString(),
    drainStale: isDrainStale(Date.now(), startedAt, lastDrainAt),
    queues: queues.map((m) => ({ queue: m.queueName, length: m.queueLength, oldestAgeSec: m.oldestMessageAgeSec })),
  };
}
log.info("jobs ready", {
  ai: model === null ? "off (no ANTHROPIC_API_KEY)" : ai.model,
  internalRoutes: jobsConfig.internalSecret !== null,
});

const app = createApp({
  clock: deps.clock,
  log,
  uatisInbound: createDbUatisInboundStore(deps),
  webNfInbound: createDbWebNfInboundStore(deps),
  publicApi: createPublicApiBackend(deps),
  jobs: {
    schedule: (kicks) => runtime.schedule(kicks),
    startDrain,
    internalSecret: jobsConfig.internalSecret,
    drainDeadlineMs: jobsConfig.drainDeadlineMs,
    health: jobsHealth,
  },
});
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
