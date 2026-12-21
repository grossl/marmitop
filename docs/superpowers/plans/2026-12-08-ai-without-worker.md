# Atendente IA without the worker

**Status:** in progress · ADR-045 accepted · phases 0–4 built 2026-12-08, phases 5 and 6 built 2026-12-21 (ADR-047; the check against real siblings happens at the first production deploy)

Today an AI turn needs `apps/worker`, an always-on Bun process on Fly. The worker reads `mt_ai_turns`, runs `runAiTurn`, and then sends the reply through a second queue, `mt_outbound_messages`, which it also reads. When the worker is down, the AI does not answer and no message goes out.

PetCare Plus plans its assistant with **no long-running worker** (`petcareplus/.claude/docs/whatsapp-assistant-plan.md`): a trigger (a webhook or a `pg_cron` job) starts every turn, and the turn runs in a request that ends when the turn ends. This plan does the same in Marmitop.

## What changes and what stays

The AI design in [12.ai-order-assistant.md](../../12.ai-order-assistant.md) stays: tools, prompt, cart, summary, guards, quota, budget, `ai_runs`, usage. `runAiTurn` already lives in `@mt/http`. The worker is only a thin adapter (`apps/worker/src/handlers/ai-turn.ts`, 52 lines). So this is a change of **who starts the turn**, not of the turn.

| Part | Today | After |
|---|---|---|
| Who starts an AI turn | The worker reads `mt_ai_turns` after the 3-second delay. | The api, right after it answers the Uatis webhook (`defer`). A `pg_cron` drain picks up anything the api lost. |
| Who sends the reply | The worker reads `mt_outbound_messages`. | The same deferred task, right after the turn commits. The drain is the backstop. |
| Where the model key lives | Worker only. | api only. The dashboard still never loads it. |
| Queues (pgmq) | Read by the worker. | Kept as the durable outbox. Read by the api's drain endpoint. |
| Idempotency | `ai_turn_claimed_at`, `send_claimed_at`, `usage_events (kind, ref_id)`. | Unchanged. They make "run now" plus "drain later" safe. |

### Where PetCare and Marmitop differ

PetCare's plan has three ideas that Marmitop does not need:

| PetCare decision | Marmitop |
|---|---|
| Chats live only in Uatis; the AI state goes in Uatis `conversations.extra`. | Marmitop already stores `conversations` and `messages` and has its AI columns. No change. |
| A bot user with `wa_*` `SECURITY DEFINER` functions, because the api has no database role. | The api already connects as `app_service` and runs tools in `withRestaurantContext` under RLS. No new principal. |
| `ai_runs` becomes the turn lock. | Marmitop already locks with `conversations.ai_turn_claimed_at`. No change. |

What Marmitop takes from PetCare: the trigger model (webhook → answer `200` → run the turn after the response), the per-minute `pg_cron` sweep through `pg_net`, and the shared-secret internal endpoint.

## Decisions

| # | Question | Decision | Rejected |
|---|---|---|---|
| 1 | Scope: only the AI, or the whole worker? | The whole worker, in phases. The AI reply, `order_received`, and attendant replies all go through `mt_outbound_messages`, so the AI cannot run without a sender. Once the job runner is in the api, the other queues (invoices, outbound webhooks, `mt_sync`) cost little to move. Phases 1–3 make the AI work with no worker; phase 4 moves the rest; phase 5 deletes `apps/worker`. | Keep the worker for everything but `mt_ai_turns`: the AI reply still waits for the worker to send it. |
| 2 | Keep pgmq? | Yes. Every job is still enqueued in the same transaction as the event that causes it (ADR-007). The queue is the outbox that survives a lost request. | Run jobs only in memory after commit: a crash loses the job. |
| 3 | What runs a job? | **Run now, drain later.** After commit, the process that enqueued a job runs it at once in a deferred task (`defer`). A `pg_cron` job calls `POST /internal/jobs/drain` through `pg_net` every 10 seconds; the drain runs whatever is visible (delayed retries, lost deferred tasks, `pg_cron`-enqueued polls). | Drain only: up to 10 s extra latency on every reply. Run now only: no retries, nothing recovers a crash. |
| 4 | How do "run now" and the drain not run the same job twice at once? | The deferred task first calls `pgmq.set_vt(queue, msg_id, <handler visibility timeout>)`, so the drain cannot read that message while it runs. On success it archives the message; on a failure it applies the same retry rule the worker applies today. If the process dies, the message comes back after the timeout. That is the same crash behavior the worker has today (180 s for `ai.turn`, then `stale` → "Precisa de atendente"). | A separate lock table. pgmq's visibility timeout already is the lock. |
| 5 | Who runs jobs that the **dashboard** enqueues (attendant reply, status messages, invoice issue)? | The dashboard calls the api's `POST /internal/jobs/run` with `{ queue, msgId }` inside Next.js `after()`. Every job runs in the api, so web-nf and Uatis calls and the Anthropic key stay in one runtime. | The dashboard runs the handlers itself: a second place that holds the job code and every integration. |
| 6 | Where do the job framework and handlers live? | A new package `packages/jobs` (`@mt/jobs`): the framework (`QueueWorker` logic split into `runOne` and `drain`), the five handlers, their stores, and `AnthropicAssistantModel`. Only `apps/api` imports it. | Keep them in `apps/worker` and import an app from an app: breaks ADR-001. |
| 7 | How does a deferred task outlive the response? | A `defer(fn)` port. On Bun (Fly), it starts the promise and tracks it, so `SIGTERM` waits for running tasks (as the worker does). On Vercel, it is `waitUntil` from `@vercel/functions`. The api does not care which. | Code tied to one host. |
| 8 | Where does the api run? | **Open question for the owner.** Phases 1–5 work on Fly as it is: the worker machine goes away and the api stays one container. Phase 6 moves the api to Vercel (Fluid compute, `maxDuration` 300 s, Supavisor transaction pooler with `prepare: false`), as PetCare does. Recommended, but a separate ADR. | — |

ADR-045 records decisions 1–7. ADR-046 records decision 8 if the owner chooses Vercel.

## Flow of one customer message

```
Customer ─WhatsApp─> backend-uatis
                       │ POST message.created  (X-Uatis-Signature)
                       ▼
apps/api   POST /v1/webhooks/uatis/{restaurant_id}
  1. Verify, ingest, runInboundAutomation, enqueueAiTurn — one transaction, as today.
     sendJob returns msg ids; the transaction collects them as "kicks".
  2. Answer 200 (Uatis gives up after 10 s).
  3. defer(): for each kick
       outbound kick (welcome, closed, order_received)  → runOne now
       ai.turn kick → sleep until the job's 3 s delay ends → runOne:
           set_vt(180 s) → runAiTurn (budget 100 s) → archive
           the reply's messages row + mt_outbound_messages job are its own kicks
           → runOne(outbound) → backend-uatis POST /v1/messages
  4. The deferred task ends.

pg_cron every 10 s ─pg_net─> POST /internal/jobs/drain   (X-Mt-Internal-Secret)
  - reads each queue for up to 40 s, finishes running jobs, returns
  - picks up: delayed retries (20 s model retry, 1m/5m/... sends), `locked` re-enqueues (5 s),
    jobs whose deferred task died (after their visibility timeout), invoice polls, webhook sweeps
```

The guards of 12.ai-order-assistant.md ("Guards in the worker") do not change: `superseded`, `paused`, `answered`, `stale`, `blocked`, `locked`. Rename the section "Guards in the turn".

### Kicks

- `sendJob` already returns the pgmq `msg_id`. Add `tx.kicks.push({ queue, msgId, delaySeconds })` in a small wrapper, so every enqueue site (`enqueueAiTurn`, `enqueueOutbound`, `automatic.ts`, `ai/messages.ts`, invoice issue, webhook delivery) records its kick with no other change.
- The caller runs the kicks only **after commit**. A rolled-back transaction has no kicks.
- A kick with a delay (the 3-second AI debounce, a `locked` re-enqueue) sleeps in the deferred task, then runs. A delay longer than 15 s is not kicked; the drain takes it.
- A kick that finds its message gone (the drain already ran it) or invisible does nothing.

### Drain

- `POST /internal/jobs/drain`: shared secret in `X-Mt-Internal-Secret`, compared in constant time, never logged. Refused without `MT_INTERNAL_SECRET`.
- Reads each queue in a fixed order (`mt_outbound_messages` first), concurrency 4, stops reading after 40 s, waits for running jobs (an AI turn can take up to 100 s), then answers. The route's time limit must be above 150 s.
- Several drains may overlap; pgmq visibility makes that safe, as several workers are safe today (11.operations.md).
- `ADR-034` stays: periodic jobs do not back off.

### Turn budget and shutdown

- The 100-second budget and the 120-second stale window stay.
- The `shutdown` signal comes from the `defer` port: on Bun, `SIGTERM` aborts it and the turn retries after 5 s as today. On Vercel there is no shutdown signal; only the budget applies.

## Database changes (migration 0034)

| Object | Purpose |
|---|---|
| `pg_net` extension | Guarded like the other extensions in 0000 (warning when missing, e.g. the integration-test database). |
| `mt.internal_secret` in Vault | The secret the drain call sends. Read only by the cron function. |
| `mt.call_job_drain()` | `net.http_post` to `<api base url>/internal/jobs/drain` with the secret header. The base URL is a setting (`mt.settings` or a Vault entry), set per environment. |
| `cron.schedule('mt_job_drain', '10 seconds', 'select mt.call_job_drain()')` | The backstop. |
| `mt_trim_net_responses` | Daily trim of `net._http_response`. |

No table changes. `mt_ai_turns` and the other queues stay.

## Configuration

| Variable | Where | Change |
|---|---|---|
| `ANTHROPIC_API_KEY`, `MT_AI_MODEL`, `MT_AI_EFFORT` | api | Move from the worker. The api refuses to start in production with an empty key (today's worker rule). |
| `MT_INTERNAL_SECRET` | api, dashboard | New. Same value as the Vault entry. |
| `MT_API_INTERNAL_URL` | dashboard | New. Where the dashboard posts `/internal/jobs/run`. |
| `MT_WORKER_CONCURRENCY`, `WORKER_HEALTH_PORT` | — | Gone with the worker. Drain concurrency becomes `MT_JOBS_CONCURRENCY` on the api. |

07.security.md: the dashboard and the api now hold `MT_INTERNAL_SECRET`; `ANTHROPIC_API_KEY` moves from the worker to the api. 11.operations.md: health moves from worker `/health` to the api `/v1/health` (queue depth, last drain age); the alert "worker health failing" becomes "no drain in 2 minutes".

## Phases

Each phase ends green (`bun run typecheck`, `bun run test`) and with a short report in `docs/reports/`.

0. **Spec.** ADR-045. Update 04.architecture.md (services, queue design), 05.data-model.md (0034), 07.security.md, 11.operations.md, 12.ai-order-assistant.md (Flow, "Guards in the turn", Privacy: key in the api).
1. **`packages/jobs`.** Move the framework, handlers, stores, and the Anthropic adapter out of `apps/worker` with their tests. Split `QueueWorker` into `runOne(queue, msgId)` and `drain({ deadlineMs })`, sharing the attempt, retry, and archive code. `apps/worker` imports the package and keeps running, so nothing changes in production yet.
2. **Kicks and the internal routes.** Kick collection on the transaction; the `defer` port (Bun and Vercel adapters); `POST /internal/jobs/run` and `POST /internal/jobs/drain` in `apps/api`; the Uatis webhook runs its kicks after `200`. Tests: kicks only after commit, `set_vt` stops a parallel drain from running the same message, a lost deferred task is drained after its timeout, a rolled-back transaction has no kicks, the secret check.
3. **AI and messages without the worker.** Migration 0034 (`pg_net`, Vault secret, `mt_job_drain`). The api loads the model. The dashboard posts its kicks with `after()`. Stop the worker in staging and check the full ADR-025 flow: message → turn → summary → "sim" → order → `order_received`, plus a burst, an attendant reply during the delay, a model retry, and a killed api during a turn (→ `stale` after 180 s).
4. **The other queues.** Kicks for invoice issue and cancel, outbound webhooks, and "Atualizar"; `mt_invoice_poll` and `mt_webhook_sweep` jobs are picked up by the drain. Run `e2e-nf` and the webhook-delivery integration test against the drain.
5. **Delete `apps/worker`.** Move `eval/`, `e2e-nf/`, and `e2e-uatis/` to `packages/jobs` (`bun run --cwd packages/jobs eval:ai`). Remove the Dockerfile, `fly.toml`, the CI image, the launch config, and the Fly app. Update CLAUDE.md (architecture list, ports, commands).
6. **(If the owner chooses Vercel)** ADR-046. Hono on Vercel, Supavisor pooler, `maxDuration`, Fluid compute on, `waitUntil` adapter, Vercel region `gru1`. Remove the api Dockerfile and `fly.toml`.

## Tests to add

- `runOne` and `drain` share the retry schedule, `job_attempts` rows, and ADR-034 periodic rules (the existing framework tests, run against both).
- A kick and a drain race on the same message: exactly one `job_attempts` row per try, one send, one `ai.reply`.
- An AI turn started by a kick and the same job picked up by a drain after `set_vt` expires: the second run stops as `answered` or `stale`, never a second reply or order.
- The internal routes refuse a missing or wrong secret, and never echo it.
- Migration 0034 applies on the integration-test database with no `pg_cron` or `pg_net` (warning only).

## Risks

- **A long turn inside a request.** On Fly this is a normal promise. On Vercel it depends on `waitUntil` and the function's `maxDuration`; a timeout kills the turn and the job returns after 180 s as `stale`. Keep the budget below the limit and alert on `stale` runs.
- **The api now does the worker's work.** One slow web-nf call or AI turn shares the api's resources with webhook receipt. On Fly, size the api machine for it; on Vercel, each request is its own instance.
- **pg_net calls are fire-and-forget.** A failed drain call shows only in `net._http_response`. The "no drain in 2 minutes" health check covers it.
- **Dashboard kicks need the api.** When the api is down, attendant replies wait for the drain, which also needs the api. Same as today with the worker down.

## Open questions

1. Move the api to Vercel (phase 6), or keep it on Fly?
2. Drain interval: 10 seconds (recommended, recovers lost kicks fast) or 1 minute (as PetCare)?
3. Delete the worker in this release, or keep it deployable for one release as a fallback (both can run at once safely)?
