# ADR-047 — The api runs on Vercel, and the worker is gone

**Status:** accepted · 2026-12-21 · amends ADR-045 (host, drain schedule, health) · closes phases 5 and 6 of [2026-12-08-ai-without-worker.md](../superpowers/plans/2026-12-08-ai-without-worker.md)

## Question

ADR-045 moved every job into the api and left two things open: where the api runs, and when `apps/worker` goes. The api has only a Docker image and a Fly configuration, and it was never deployed. PetCare+ and `backend-uatis` run their apis on Vercel, with Postgres starting the background work. Should Marmitop do the same?

## Options

1. **Fly.** The code runs as it is. It keeps a second host, a second bill, and a second place for secrets, for one container.
2. **Vercel, as PetCare+ and `backend-uatis` do.** One host for the dashboard and the api. The api must stop relying on a process that lives forever.

## Tradeoffs

Vercel starts and stops instances at will. Four things in the api assumed one long-lived Bun process:

* a deferred task lived as long as the process;
* a kick slept with `Bun.sleep`, which Node does not have;
* `/internal/jobs/health` remembered the last drain in memory, which says nothing about other instances;
* a missing `ANTHROPIC_API_KEY` or `MT_INTERNAL_SECRET` was allowed, because the worker covered for it.

A task longer than the function's limit is killed. The longest path is a drain that starts an AI turn at its 40-second deadline: 40 s, plus the 100-second turn budget, plus the reply's send. PetCare+'s 120 seconds is too short for it.

## Choice

Option 2.

* **Entry.** `apps/api/src/server.ts` reads the configuration and builds the app. `src/index.ts` serves it with Bun for local development. `src/vercel.ts` adapts it to Vercel's Node runtime. `scripts/build-vercel.ts` bundles that entry with Bun into `.vercel/output` (Build Output API), as in PetCare+.
* **Limits.** `maxDuration` is 300 seconds. The region is `gru1`, next to the database.
* **Deferred work.** `WaitUntilDeferrer` hands each task to `waitUntil`. A task that a task starts (an AI reply's send) belongs to the first one, so the function stays alive until the whole chain ends.
* **Refuse to start.** With `MT_ENV=production` the api needs `MT_INTERNAL_SECRET` (32 characters or more) and `ANTHROPIC_API_KEY`. Without them it does not start, and the log names the variable. On Vercel every request then answers 500.
* **Drain only when due.** Migration 0037 makes `mt.call_job_drain()` return without a request when no queue has a visible message. An idle database causes no function calls.
* **Health from the queues.** `GET /internal/jobs/health` answers 503 when a message has been visible for more than 2 minutes: the drain should have taken it within 10 seconds. It reads Postgres, so any instance gives the same answer. The fields are `ai`, `stalled`, and `queues` (`queue`, `length`, `overdueSec`).
* **The worker is deleted**, with both Dockerfiles, both `fly.toml` files, `.dockerignore`, and the CI image job. The poll loop goes from `@mt/jobs`. The eval and the end-to-end scripts move to `packages/jobs`.

## Consequences

* The Vercel project `marmitop-api` has root directory `apps/api`. Its production branch is `main`.
* Nothing migrates the database on deploy. Run the migration runner from a trusted shell before the code that needs it.
* `DATABASE_URL` on Vercel uses the transaction pooler (port 6543), because each instance opens its own connections.
* On Vercel no `SIGTERM` reaches a running turn. A killed turn returns after its 180-second visibility timeout, as after a crash.
* With no `ANTHROPIC_API_KEY` in development, AI turns wait in `mt_ai_turns`.
