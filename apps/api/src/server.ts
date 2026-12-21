// Builds the api from the environment, for both entries: index.ts (Bun, local) and vercel.ts
// (ADR-047). A missing or forbidden variable refuses the start and is reported by name only
// (04.architecture.md "Configuration"); MT_ALLOW_PRIVATE_HOSTS with MT_ENV=production is refused
// (ADR-017 #5).

import { overdueSeconds, QUEUE_NAMES, queueMetrics, withoutContext } from "@mt/db";
import {
  createDbUatisInboundStore,
  createDbWebNfInboundStore,
  createPublicApiBackend,
  createServiceDeps,
  readServerConfig,
  type ServiceDeps,
} from "@mt/http";
import {
  AnthropicAssistantModel,
  buildRegistry,
  createJobRuntime,
  type Deferrer,
  type JobRuntime,
  PgmqQueueClient,
  readAiConfig,
  readJobsConfig,
} from "@mt/jobs";
import type { Hono } from "hono";

import { createApp } from "./app";
import { isStalled, type JobsHealth, singleFlightDrain } from "./http/jobs";
import type { ApiLogger } from "./http/types";

export interface ApiServer {
  readonly app: Hono;
  readonly deps: ServiceDeps;
  readonly runtime: JobRuntime;
}

export type ApiServerResult =
  | { readonly ok: true; readonly server: ApiServer }
  /** Names of the variables to fix. Never a value. */
  | { readonly ok: false; readonly missing: readonly string[] };

export interface ApiServerOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: ApiLogger;
  /** How work outlives the response: `TrackedDeferrer` on Bun, `WaitUntilDeferrer` on Vercel. */
  readonly defer: Deferrer;
}

export function createApiServer({ env, log, defer }: ApiServerOptions): ApiServerResult {
  const configResult = readServerConfig(env);
  // An unset MT_ENV counts as production, also when the rest of the configuration is wrong.
  const production = env.MT_ENV !== "development" && env.MT_ENV !== "test";
  const jobsResult = readJobsConfig(env, { production });
  const ai = readAiConfig(env);
  const missing = [
    ...(configResult.ok ? [] : configResult.missing),
    ...(jobsResult.ok ? [] : jobsResult.missing),
    // Nothing else answers customers (ADR-047), so production never runs without the key.
    ...(production && ai.apiKey === null ? ["ANTHROPIC_API_KEY"] : []),
  ];
  if (!configResult.ok || !jobsResult.ok || missing.length > 0) return { ok: false, missing };

  const config = configResult.config;
  const jobsConfig = jobsResult.config;
  if (config.allowPrivateHosts)
    log.warn("MT_ALLOW_PRIVATE_HOSTS=1: the SSRF guard allows private hosts (development only)");

  const deps = createServiceDeps(config);
  // ADR-045: the api runs the jobs its requests enqueue (kicks) and the pg_cron drains. With no
  // key (development) AI turns stay in the queue. Never log ai.apiKey.
  const model = ai.apiKey === null ? null : AnthropicAssistantModel.fromConfig({ ...ai, apiKey: ai.apiKey });
  const registry = buildRegistry(deps, log, model);
  const runtime = createJobRuntime({
    client: new PgmqQueueClient(deps.db, deps.contextOptions),
    registry,
    defer,
    log,
    concurrency: jobsConfig.concurrency,
  });
  const startDrain = singleFlightDrain(
    (o) => runtime.drain(o),
    (task) => defer.defer(task),
    (r) => {
      if (r.processed > 0 || r.failedQueues.length > 0) log.info("drain finished", { ...r });
    },
  );

  const health = async (): Promise<JobsHealth> => {
    const queues = await withoutContext(
      deps.db,
      async (tx) => {
        const out = [];
        for (const queue of QUEUE_NAMES) {
          const { queueLength } = await queueMetrics(tx, queue);
          out.push({ queue, length: queueLength, overdueSec: await overdueSeconds(tx, queue) });
        }
        return out;
      },
      "app_service",
    );
    // A queue with no handler (mt_ai_turns without a key) waits on purpose.
    const handled = registry.queues() as readonly string[];
    return { ai: model !== null, stalled: isStalled(queues.filter((q) => handled.includes(q.queue))), queues };
  };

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
      health,
    },
  });
  return { ok: true, server: { app, deps, runtime } };
}
