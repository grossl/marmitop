// POST /internal/jobs/run and POST /internal/jobs/drain (ADR-045).
//
// Callers: the dashboard (`after()` → run), pg_cron through pg_net (drain), and
// the host's monitor (`GET /internal/jobs/health`: 503 when no drain started in 2 minutes).
// Both send X-Mt-Internal-Secret. With no MT_INTERNAL_SECRET configured, or a
// wrong secret, the routes answer 404 and say nothing more, so they are not an
// oracle. Both answer 202 at once; the work runs in the background.

import { createHash, timingSafeEqual } from "node:crypto";
import { QUEUE_NAMES, type QueueName } from "@mt/db";
import { Hono } from "hono";
import { z } from "zod";

import type { ApiJobs } from "../http/jobs";

export const INTERNAL_SECRET_HEADER = "X-Mt-Internal-Secret";
/** ADR-045: the same limit as a kick. */
const MAX_RUN_DELAY_SECONDS = 15;

const runBodySchema = z.object({
  queue: z.enum(QUEUE_NAMES as unknown as [QueueName, ...QueueName[]]),
  msgId: z.number().int().positive(),
  delaySeconds: z.number().int().min(0).max(MAX_RUN_DELAY_SECONDS).optional(),
});

function sameSecret(expected: string, given: string | undefined): boolean {
  if (given === undefined) return false;
  // Hash both so the comparison is constant time and length-independent.
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

const notFound = { error: { code: "not_found", message: "Route not found." } };

export function internalJobRoutes(jobs: ApiJobs): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (jobs.internalSecret === null || !sameSecret(jobs.internalSecret, c.req.header(INTERNAL_SECRET_HEADER))) {
      return c.json(notFound, 404);
    }
    await next();
  });
  app.post("/run", async (c) => {
    const body = runBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: { code: "validation_failed", message: "Invalid body." } }, 422);
    jobs.schedule([{ queue: body.data.queue, msgId: body.data.msgId, delaySeconds: body.data.delaySeconds ?? 0 }]);
    return c.json({ accepted: true }, 202);
  });
  app.get("/health", async (c) => {
    const health = await jobs.health();
    return c.json(health, health.drainStale ? 503 : 200);
  });
  app.post("/drain", (c) => {
    const started = jobs.startDrain({ deadlineMs: jobs.drainDeadlineMs });
    return c.json({ started }, 202);
  });
  return app;
}
