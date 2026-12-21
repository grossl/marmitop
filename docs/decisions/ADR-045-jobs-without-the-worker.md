# ADR-045 — Jobs run in the api, with no worker process

**Status:** accepted · 2026-12-08 · amended by ADR-047 (Vercel, drain when due, health) · amends ADR-007, ADR-025 · plan: [2026-12-08-ai-without-worker.md](../superpowers/plans/2026-12-08-ai-without-worker.md)

## Question

Every queued job runs in `apps/worker`, an always-on Bun process. An AI turn (`mt_ai_turns`) and its reply (`mt_outbound_messages`) wait for that process. When it is down, the Atendente IA does not answer and no message goes out. PetCare Plus plans its assistant with no long-running worker: a webhook or a `pg_cron` job starts each turn, and the turn runs in the request. Can Marmitop run its jobs the same way and drop the worker?

## Options

1. **Keep the worker.** No change.
2. **Move only `mt_ai_turns` to the api.** The AI reply still goes through `mt_outbound_messages`, which only the worker reads. The worker stays required.
3. **Move every job to the api: run now, drain later.** Jobs stay in pgmq. After commit, the process that enqueued a job asks the api to run it at once. A `pg_cron` job calls an api drain endpoint through `pg_net` as the backstop.
4. **Run jobs only in memory after commit.** No queue. A crash loses the job.

## Tradeoffs

Option 3 keeps the outbox (ADR-007), the retry schedule, `job_attempts`, ADR-034, and every idempotency guard. It removes one deployed process and its host. It adds two internal routes, one shared secret, `pg_net`, and a claim function. The api now does the worker's work, so a slow web-nf call or a 100-second AI turn shares the api's resources.

Option 2 does not meet the goal. Option 4 breaks the outbox rule.

## Choice

Option 3.

1. **Scope.** Every queue moves. The worker app is deleted when the api runs all of them (plan phase 5).
2. **pgmq stays.** Producers still enqueue in the event's transaction.
3. **Run now, drain later.** After commit, a deferred task runs each new job (a "kick"). `pg_cron` calls `POST /internal/jobs/drain` through `pg_net` every 10 seconds.
4. **One run at a time.** A kick claims its message with `mt.claim_job(queue, msg_id, vt)`: it sets the visibility timeout only when the message is visible now. A message the drain holds, or one already archived, is not claimed. The drain reads with `pgmq.read`, which skips claimed messages. A crash returns the message after its visibility timeout, as with the worker.
5. **Dashboard jobs** run in the api: the dashboard posts `{ queue, msgId }` to `POST /internal/jobs/run` inside `after()`.
6. **`packages/jobs` (`@mt/jobs`)** holds the framework, the handlers, the stores, and the Anthropic adapter. Only `apps/api` (and `apps/worker` until phase 5) imports it. The framework offers `runOne(queue, msgId)` and `drain({ deadlineMs })` next to the poll loop; all three share the attempt, retry, and archive code.
7. **A `defer(fn)` port** runs work after the response. On Bun it tracks the promise so `SIGTERM` waits for it. On Vercel it is `waitUntil`.
8. **Host.** The api stays on Fly for now. A move to Vercel needs its own ADR and the owner's choice. (Done: ADR-047.)
9. **Rollout.** The worker stays deployable for one release after phase 4. The worker and the drain may run at once: pgmq visibility and `mt.claim_job` keep that safe.

## Consequences

* Migration 0034 adds `mt.claim_job`. A later migration adds `pg_net`, the Vault secret, and the `mt_job_drain` schedule.
* `ANTHROPIC_API_KEY` moves from the worker to the api (12.ai-order-assistant.md "Privacy and security", 07.security.md). The dashboard still never loads it.
* 04.architecture.md "Queue design" and the job framework section change now. 05, 07, 11, and 12 change in the phase that changes their behavior.
* Health moves from worker `/health` to the api: queue depth and the age of the last drain.
