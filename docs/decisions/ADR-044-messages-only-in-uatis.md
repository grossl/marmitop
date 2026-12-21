# ADR-044 — Keep WhatsApp messages only in backend-uatis?

**Status:** proposed · 2026-12-08 · waits for the owner's choice · related to ADR-002, ADR-017, ADR-023, ADR-025, ADR-033, ADR-042

## Question

Marmitop stores every WhatsApp conversation and message twice. `backend-uatis` stores them in its `contacts`, `conversations`, and `messages` tables. Marmitop copies them into its own `conversations` and `messages` (migration 0005), through the push webhook and the "Atualizar" poll (ADR-042).

PetCare Plus plans to keep chats only in `backend-uatis` and read them through its API (`petcareplus/.claude/docs/whatsapp-assistant-plan.md`, decision 7). Should Marmitop do the same?

This question is separate from removing the worker (`docs/superpowers/plans/2026-12-08-ai-without-worker.md`). The worker exists because queued jobs need a runner, not because messages are stored twice.

## What depends on the local copy today

| # | Feature | Depends on | Source |
|---|---|---|---|
| 1 | Live inbox | `messages` and `conversations` in the `supabase_realtime` publication. Conversas updates with no polling. | migration 0013, FR-010 |
| 2 | Order link in the chat ("Pedido #ORD-001") | `messages.order_id`, a composite foreign key to `orders`. | migration 0005, 0007 |
| 3 | "IA" tag and the `answered` guard | `messages.ai_run_id`. | migration 0020, ADR-025 |
| 4 | Who replied | `messages.sent_by` (the attendant's user id). | migration 0005 |
| 5 | Automatic messages | `messages.automatic_kind`. "Closed once per conversation in 12 hours" and "welcome on first contact" are SQL checks in the ingest transaction. | ADR-015, ADR-026 |
| 6 | AI guards and history | `superseded`, `answered`, and the 20-message history are queries on `messages` inside the turn's transaction. | `packages/http/src/services/ai/turn.ts`, `ai/messages.ts` |
| 7 | At-most-once send | `messages.send_claimed_at` claims the row in a committed transaction before the HTTP call. `backend-uatis` has no idempotency key on send. | migration 0015, ADR-017 #4 |
| 8 | Menu order drafts | The inbound text with the draft reference becomes an order in the ingest transaction. | ADR-033 |
| 9 | Inbox list | `conversations.unread_count`, last-message preview, search, and the "Precisa de atendente" filter (`ai_mode`, `ai_pause_reason`). | migration 0005, 0020 |
| 10 | Public API | Message views for API-key clients. | `packages/http/src/services/public-api/views.ts`, 06.api-spec.md |
| 11 | Customer link | `conversations.customer_id` joins a chat to a Marmitop customer and their order history. | migration 0005 |

## What backend-uatis offers today

* `GET /v1/conversations`, `GET /v1/conversations/{id}`, `GET /v1/messages`, `GET /v1/messages/{id}` (role `member`), and `POST /v1/messages`.
* A `conversations.extra` jsonb column, with no write route. PetCare's plan asks for `PATCH /v1/conversations/{id}`.
* Message `status` as `{ state, errors }`.
* No free-form metadata on a message, no idempotency key on send, and no browser realtime channel for client apps.

## Options

1. **Keep the local copy (today).** `backend-uatis` is the transport. Marmitop owns the chat data it needs.
2. **Messages only in backend-uatis.** Drop Marmitop's `messages` table and the chat columns. Read chats through the `backend-uatis` API. Keep Marmitop-only facts (order link, AI run, attendant, automatic kind, AI state) in Marmitop side tables keyed by the `backend-uatis` message or conversation id, or in `backend-uatis` `extra`.
3. **Local copy as a cache, backend-uatis as the source of truth for status.** Keep the tables and every feature. Delivery and read status come from `backend-uatis` on read, so a lost `message.updated` push no longer leaves a stale status (ADR-042 "Tradeoffs").

## Tradeoffs

### Option 2 gains

* One store for message text. No ingest and sync code (`ingest-inbound.ts`, `gateway-events.ts`, `uatis_event_receipts`).
* No lost pushes. "Atualizar" and its timestamp poll can go.
* A message sent from the `backend-uatis` dashboard shows in Marmitop with no extra work.

### Option 2 costs

* **Live inbox (#1).** No Realtime. Conversas must poll `backend-uatis`, or `backend-uatis` must add a browser channel. A Marmitop webhook could ping the browser through a Realtime broadcast with no stored row, but that is new code.
* **Links (#2, #3, #4, #5, #11).** Each needs a Marmitop side table keyed by a `backend-uatis` id, or `backend-uatis` must store metadata on messages. A join from an order to its messages becomes an API call plus a side-table read.
* **Guards lose their transaction (#6).** `superseded` and `answered` become HTTP reads with no transaction around them. Between the read and the reply a new message can arrive. PetCare accepts this with a lock row; Marmitop would need the same redesign for every guard and the 12.ai-order-assistant.md "Review rulings".
* **At-most-once send (#7).** The claim needs a row before the HTTP call. With no local message row, Marmitop needs a side table for outbound sends anyway, until `backend-uatis` adds an idempotency key.
* **Automatic message rules and drafts (#5, #8)** move from SQL in one transaction to API reads plus side tables.
* **Search, unread counts, filters, the public API (#9, #10)** depend on what `backend-uatis` can filter. Today it filters by direction and timestamp, not by text, unread state, or AI pause reason.
* **Outage.** When `backend-uatis` is down, Conversas, the chat on an order, and the AI history are all empty. Today only sending stops.
* **Migration.** Existing rows, foreign keys from `orders`, `ai_runs`, and `ai_carts` to `conversations`, RLS policies, and the tests that cover FR-010 to FR-119 and FR-180 to FR-219 all change.
* **Changes in backend-uatis.** At least: `PATCH /v1/conversations/{id}` for `extra`, metadata on `POST /v1/messages`, an idempotency key on send, and text search on `GET /v1/messages`. CLAUDE.md says Marmitop never modifies `backend-uatis`, so its owner must schedule these changes.

### Option 3

Keeps every feature and fixes the one real defect of the copy: a status that stops at the last push Marmitop saw. It costs one `GET /v1/messages/{id}` when a person opens a message whose status may be stale, or a short refresh when a conversation opens. It does not remove the sync code.

## Recommendation

Option 1, and Option 3 later if stale delivery status becomes a support problem.

PetCare has no message tables yet, so storing only in `backend-uatis` costs it nothing to build. Marmitop has eleven features built on the local copy, and five of them rely on a database transaction that an HTTP API cannot give. Option 2 rewrites the inbox, the AI guards, the send claim, and the automatic messages, and needs four changes in `backend-uatis`, to remove one sync path that works today.

## Choice

Pending. The owner chooses between Option 1, 2, and 3. Until then, Option 1 stays in force, and the plan to remove the worker does not depend on this choice.

## Consequences

* Option 1: no change.
* Option 2: a new spec section in 04.architecture.md and 05.data-model.md, a migration plan for existing rows, a redesign of the guards in 12.ai-order-assistant.md, and a change request to `backend-uatis` before any Marmitop work starts.
* Option 3: one new requirement for status reads, and an update to ADR-042 "Tradeoffs".
