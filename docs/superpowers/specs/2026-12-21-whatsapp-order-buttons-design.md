# WhatsApp order buttons — design

**Status:** flow approved by the owner · payment methods added at the owner's request · spec waits for review · 2026-12-21
**Repository:** `marmitop` only. `backend-uatis` does not change.
**Extends:** 12.ai-order-assistant.md, ADR-025, ADR-027, ADR-029

## Problem

A customer can already order on WhatsApp in two ways: the AI assistant takes the order in the chat, or the customer sends a cart from the public menu page. In the chat, the customer must type every answer. The assistant also never asks how the customer will pay, so staff must ask and set the method later (FR-184, FR-188).

Two gaps stop Marmitop from offering buttons:

* `WhatsAppGateway` sends only text and templates.
* `mapUatisMessage` maps a button tap to `unsupported` with the body `[mídia não suportada]`. The prompt tells the assistant to hand off on that text. A tap would send the customer to a person.

`backend-uatis` already accepts `interactive` on `POST /v1/messages`, and it already delivers taps in `message.created`.

## Goal

The customer taps for the fixed choices of an order: open the menu, Retirada or Entrega, the payment method, and confirm. The customer can still type every answer. The order reaches the board with its payment method.

## Customer flow

| Step | Message from the restaurant | Buttons |
|---|---|---|
| First contact, or the customer asks for the full menu | Text from the assistant | Link: `Ver cardápio` |
| The cart has items and no fulfillment | Text from the assistant | `Retirada`, `Entrega` |
| Fulfillment and address are known, and the payment method is not | Text from the assistant | List `Escolher`: `Pix`, `Dinheiro`, `Cartão de crédito`, `Cartão de débito` |
| The method is Dinheiro | "Precisa de troco? Para quanto?" | `Sem troco` |
| The cart is complete | The order summary, rendered by the server | `Confirmar`, `Alterar`, `Atendente` |

What each tap does:

* **Ver cardápio** opens `/m/{public_id}`. WhatsApp sends no reply for a link. The order then follows ADR-033, with no change.
* **Retirada**, **Entrega**, the payment methods, **Sem troco**, **Alterar**, and **Atendente** reach the assistant as the button title, as if the customer typed it. For `Alterar`, the assistant asks what to change. For `Atendente`, it calls `handoff_to_human` with `customer_request`.
* **Confirmar** creates the order with no model call when it matches the current summary.

## Decisions

| Question | Decision | Reason |
|---|---|---|
| Who writes the buttons? | The server. The model picks one of four fixed sets. | The model cannot invent a button, an id, or a URL. |
| Where does `Confirmar` run? | In the `mt_ai_turns` job, before the model call. Not in the ingest transaction. | The job already has the conversation claim, the guards, and the retries. The cart cannot change while a second turn runs. |
| What stops an old `Confirmar` button? | Its id holds the cart id and the cart version. | WhatsApp keeps old buttons active. |
| Is there a new setting? | No. Buttons are on when the assistant is on. | Text stays as the fallback. |
| How does the customer pick a payment method? | A WhatsApp list with four rows. | Reply buttons stop at 3, and Marmitop has 4 methods. A list asks one question. |
| Is the payment method required? | Yes, for an assistant order. The assistant asks for it before the summary. | The customer confirms the method in the summary, and staff do not have to ask. This replaces part of ADR-025 Decision 2. |
| Does Marmitop collect the payment? | No. It records the method only. | The customer pays the restaurant, as for a menu order. |
| Items in WhatsApp lists, and forms? | Out of scope. | The menu page already shows the items with live prices and no 10-row limit. |

## Design

### 1. Data model (migration 0038)

```sql
alter table public.messages
  add column interactive jsonb,
  add column reply_id text check (char_length(reply_id) between 1 and 256),
  add constraint messages_interactive_outbound check (direction = 'out' or interactive is null),
  add constraint messages_reply_inbound check (direction = 'in' or reply_id is null),
  add constraint messages_one_format check (interactive is null or template_name is null);

alter table public.ai_carts
  add column payment_method text
    check (payment_method in ('pix', 'dinheiro', 'cartao_credito', 'cartao_debito')),
  add column change_answered boolean not null default false,
  add column change_for_cents bigint check (change_for_cents > 0),
  add constraint ai_carts_change check (
    (payment_method is not distinct from 'dinheiro' or not change_answered)
    and (change_for_cents is null or change_answered));
```

* `interactive` holds the buttons of an outbound message, without the body. `messages.body` stays the only copy of the text, so the inbox, the preview, and the AI history keep working.
* `reply_id` holds the id of the button or list row the customer tapped.
* `change_answered` separates "not asked yet" from "no change needed" (`change_answered` true, `change_for_cents` null).
* `orders` does not change. It already has `payment_method` and `change_for_cents`.

Take the next free number if another migration lands first.

```ts
type MessageButtons =
  | { kind: "buttons"; buttons: { id: string; title: string }[] } // 1 to 3
  | { kind: "list"; button: string; rows: { id: string; title: string }[] } // 1 to 10
  | { kind: "link"; link: { title: string; url: string } };
```

### 2. Button ids

`packages/core/src/ai/buttons.ts` is pure. It builds and parses every id.

| Button | Id |
|---|---|
| `Retirada` | `mt:pickup` |
| `Entrega` | `mt:delivery` |
| `Pix` | `mt:pay:pix` |
| `Dinheiro` | `mt:pay:dinheiro` |
| `Cartão de crédito` | `mt:pay:cartao_credito` |
| `Cartão de débito` | `mt:pay:cartao_debito` |
| `Sem troco` | `mt:no_change` |
| `Confirmar` | `mt:confirm:{cart_id}:{version}` |
| `Alterar` | `mt:edit` |
| `Atendente` | `mt:attendant` |

An id from a webhook is data, not proof. The server loads the cart by restaurant and conversation, then compares it with the id. It never loads a cart by the id. An id that does not parse is ignored, and the message counts as text.

### 3. Read taps

`mapUatisMessage` reads three more shapes from `content` when `content.type` is `data`:

| `content.kind` | Body | `replyId` |
|---|---|---|
| `interactive`, `data.type = "button_reply"` | `data.button_reply.title` | `data.button_reply.id` |
| `interactive`, `data.type = "list_reply"` | `data.list_reply.title` | `data.list_reply.id` |
| `button` (template quick reply) | `data.text` | none |

* `GatewayMessage` gains `replyId: string | null`, and `contentType` gains `"reply"`.
* `ingestInboundMessage` stores `reply_id`. An id longer than 256 characters is stored as null.
* A form reply (`nfm_reply`) and a reply with no title stay `unsupported`.

This part is useful alone and ships first.

### 4. Send buttons

* `WhatsAppGateway` gains `sendInteractive({ to, fromAddress, body, buttons })`. `UatisGateway` sends `{ to, from_address, interactive }` to `POST /v1/messages`. `interactive` holds the body and the buttons, the link, or the list. A list goes out as one section with no title: `{ kind: "list", body, button, sections: [{ rows }] }`. `FakeGateway` records it.
* `storeAiMessage` takes an optional `interactive` value and stores it with the row.
* `OutboundStore.claim` returns `interactive`. The send job picks the template first, then the buttons, then plain text.
* **Fallback:** when `backend-uatis` answers `422 validation_failed` to `sendInteractive`, the job sends the body once with `sendText`, in the same run. The first request was refused, so the customer cannot get two messages. The job writes a warning log with the message id and no customer text.
* Every other error follows the current rules. A timeout or a 5xx is `ambiguous` and is never sent again (ADR-017).

### 5. New tool: `reply_with_buttons`

```
input:  { text: string (1 to 1000 characters), buttons: "fulfillment" | "payment" | "change" | "menu" }
output: { sent: true, note }
```

The tool stores `text` as the assistant's reply, with the fixed buttons of the chosen set. It sets `silencesReply`, so the turn sends no second text.

The tool locks the conversation row, then checks these rules in order:

| Rule | Error code |
|---|---|
| A person paused the conversation during the turn (`attendant` or `manual`) | `paused` |
| This run already sent an AI message | `already_replied` |
| An earlier tool call in the same model response failed | `previous_tool_failed` |
| `fulfillment` with an empty cart, or with fulfillment already set | `not_needed` |
| `fulfillment` when pickup is off | `pickup_disabled` |
| `payment` with an empty cart, or with a payment method already set | `not_needed` |
| `change` when the method is not Dinheiro, or when change is already answered | `not_needed` |
| `menu` with no menu link | `menu_link_unavailable` |

After `menu_link_unavailable`, `pickup_disabled`, or `not_needed`, the model answers with plain text.

**Menu link.** The api builds `{MT_DASHBOARD_URL}/m/{public_id}`. `MT_DASHBOARD_URL` is a new, optional variable of `apps/api`: the public `https` origin of the dashboard. The link is available only when the variable is set and the restaurant has a phone, because checkout is off without a phone (ADR-033). The restaurant block tells the model whether the link is available.

### 6. Payment method and change

**Tool input.** `update_cart` gains two fields. Null keeps the current value, as for the other fields.

```
payment_method: "pix" | "dinheiro" | "cartao_credito" | "cartao_debito" | null
change: { needed: boolean, amount_brl: number | null } | null
```

`amount_brl` is the note the customer pays with, in reais: `100` for "troco para 100". The server converts it to `bigint` cents. The tool description says that it is not the amount to give back.

**Rules.** The server applies them, not the model:

* `missing` gains `payment_method`. It gains `change` when the method is `dinheiro` and `change_answered` is false.
* `change` with another method fails with `change_not_cash`.
* `needed: true` with no amount fails with `change_amount_required`. The assistant asks "Para quanto?".
* An amount below the total fails with `change_too_low`, and the result gives the total. An amount equal to the total is valid (FR-035).
* A new method other than `dinheiro` clears the change.
* The total can pass the stored amount after a cart edit or a menu price change. `update_cart`, `send_order_summary`, and `place_order` each check this. They clear the change, and `missing` reports `change` again. `send_order_summary` and `place_order` then fail with `cart_incomplete`.
* Every change to these fields raises the cart `version`. An old `Confirmar` button then stops working.

**Vague answers.** For "cartão" with no type, the assistant asks "Crédito ou débito?". It does not guess.

**Summary.** The summary gains one line after the address, with the labels of the menu page: `Pagamento: Pix`, or `Pagamento: Dinheiro (troco para R$ 100,00)`, or `Pagamento: Dinheiro (sem troco)`. Move `PAYMENT_LABELS` to one shared place in `@mt/core`. Today two files hold a copy.

**Order.** `place_order` passes `payment_method` and `change_for_cents` to `createOrderInTx`. It now fails with `cart_incomplete` when `missing` is not empty. This covers a cart whose summary went out before this release. Staff can still change the method in the order detail (FR-188). An order created before this release keeps "A definir".

### 7. Summary buttons

`send_order_summary` adds `Confirmar`, `Alterar`, and `Atendente` to the summary. The confirm id holds the cart id and the version that the tool writes to `summary_version`.

The body limit for buttons is 1,024 characters. A longer summary goes out as plain text, as today, and the customer types the answer. The only change to the summary text is the payment line (section 6).

### 8. The `Confirmar` tap

`enqueueAiTurn` uses a delay of 0 seconds for a confirm id. All other messages keep the 3-second delay (ADR-040).

`runAiTurn` applies its current guards and takes the claim. When the trigger has a confirm id, it does this before any model call:

1. Load the cart.
2. If the cart is `placed` and its id matches, end the run as `silent`. The customer tapped twice.
3. If the cart is `open`, and the cart id, `version`, and `summary_version` all match the id, run `place_order`.
4. If `place_order` succeeds, finish the run as `replied`, with `model_calls = 0` and no `ai.reply` usage. When no automatic message went out, send `Recebemos seu pedido {code}!` as the AI reply.
5. In every other case, record the usage and run the normal turn. The turn context carries `confirm_tap_failed` with the reason: `outdated`, or the error code of `place_order`.

The order gets `source = 'whatsapp'`, `ai_run_id`, and the first status of FR-211 and FR-213, as today.

**Guard change.** `place_order` requires a customer message after the summary. A confirm tap now counts only when its id matches the current cart and version. Without this rule, a tap on an old button could let the model confirm a changed cart. A typed answer counts as before.

**Quota.** `enqueueAiTurn` and the turn guards still apply. When the quota is blocked, the conversation pauses and a person confirms, as with a typed "sim" today.

### 9. Prompt changes

* On the first reply, when the cart is empty and the link is available, answer with `reply_with_buttons` and `menu`. Do not write the menu in the text.
* When the customer asks for the full menu and the link is available, use `reply_with_buttons` and `menu`. When the link is not available, list the meals, as today. This changes FR-219.
* When the only next question is "Retirada ou Entrega?", ask it with `reply_with_buttons` and `fulfillment`. The drink question still comes first.
* After fulfillment and the address, ask "Como vai pagar?" with `reply_with_buttons` and `payment`. When the customer already said the method, record it and do not ask.
* When the method is Dinheiro and `missing` has `change`, ask "Precisa de troco? Para quanto?" with `reply_with_buttons` and `change`. A tap on `Sem troco` means `needed: false`.
* Remove the rule that forbids payment questions. Never send a Pix key, ask for card data, or say that a payment was received. When the customer asks for the Pix key or sends a receipt, hand off, unless `extra_instructions` answers the question.
* `Alterar` means that the customer wants a change. Ask what to change.
* `Atendente` means that the customer asks for a person.
* With `confirm_tap_failed: "outdated"` or `"not_confirmed"` (the summary is older than 30 minutes), send a new summary when the cart is complete. When the cart is empty, say that the button is no longer valid and ask what the customer wants. Never say that an order was created. With another reason, explain the problem.

### 10. "digitando…"

* `WhatsAppGateway` gains `showTyping(externalId)`: `POST /v1/messages/{id}/typing`.
* The turn calls it once, after the claim and only before a model call. It runs beside the model call, with a 3-second timeout. The turn waits for it to settle before it ends, because Vercel can stop work that nobody awaits.
* An error never fails or delays the turn. It writes a warning log.
* The call also marks the customer's message as read. The customer sees the blue ticks when the assistant starts to answer.

### 11. Dashboard

`chat-panel.tsx` shows the button or row titles under an outbound message that has `interactive`. They are labels, not controls. A tap shows as a normal customer message. The public API does not change.

## Error cases

| Case | Result |
|---|---|
| Two taps on `Confirmar` | One order. The second run is `silent`, or `superseded` when both taps arrive before the first run. |
| `Confirmar` on an old summary | No order. The assistant sends a new summary, or asks what the customer wants when the cart is empty. |
| `Confirmar` more than 30 minutes after the summary | No order. The assistant sends a new summary. |
| The customer types a message right after the tap | The tap's job ends as `superseded`. The assistant reads both messages. |
| An item is no longer available | No order. The assistant explains and offers another item. |
| The change amount no longer covers the total | No order. The assistant asks for the change again. |
| The restaurant closed after the summary | No order and no turn. The `closed` message follows FR-111. |
| A person paused the conversation | No order and no reply. The person sees the tap in the chat. |
| `backend-uatis` refuses the buttons | The customer gets the same text without buttons. |
| Meta refuses the message later | The message becomes `failed`, as today. |

## Requirements to add

| ID | Requirement |
|---|---|
| FR-264 | A button or list tap is stored with its title as the body and its id in `reply_id`. |
| FR-265 | An outbound message can carry reply buttons, a list, or one link button. On `validation_failed` it goes out once as text. |
| FR-266 | The assistant offers `Retirada` and `Entrega` as buttons when pickup is on. |
| FR-267 | The assistant offers `Ver cardápio` on first contact and when the customer asks for the full menu, when the link is available. |
| FR-268 | The summary carries `Confirmar`, `Alterar`, and `Atendente` when it has at most 1,024 characters. |
| FR-269 | A `Confirmar` tap that matches the current cart and summary creates the order with no model call and no `ai.reply` usage. |
| FR-270 | A `Confirmar` tap that does not match the current cart and summary never creates an order. |
| FR-271 | The assistant shows the typing indicator before it calls the model. A failure does not affect the turn. |
| FR-272 | The inbox shows the button or row titles of an outbound message. |
| FR-273 | The assistant asks for the payment method (`pix`, `dinheiro`, `cartao_credito`, `cartao_debito`) with a list, unless the customer already gave it. The summary shows it, and the order stores it. |
| FR-274 | For `dinheiro`, the assistant asks about change. The amount must be at least the total. The summary shows it, and the order stores it in `change_for_cents`. |

Update these documents before the code: `02.requirements.md` (also FR-035, FR-184, FR-186, FR-187, FR-188, FR-196, and FR-219), `05.data-model.md`, `11.operations.md` (`MT_DASHBOARD_URL`), `12.ai-order-assistant.md`, and a new ADR-048 that records the "Decisions" table and amends ADR-025.

## Testing

* **Core:** build and parse every id, with malformed ids. Map `button_reply`, `list_reply`, template `button`, and `nfm_reply`. The confirm match rule. The 1,024-character limit at 1,024 and 1,025.
* **Gateway:** the exact request bodies for buttons, list, link, and typing.
* **Send job:** template, buttons, and text. The fallback sends one text on `validation_failed`, and none on a timeout, a 5xx, or `outside_service_window`.
* **Database:** each new constraint accepts and refuses the right rows.
* **Turn integration:**
  * a matching tap creates one order with zero model calls and no usage;
  * two taps create one order;
  * an old tap creates no order, also when the model calls `place_order`;
  * an expired summary, a closed restaurant, a missing item, and a paused conversation create no order;
  * a cart of another conversation or restaurant is never used;
  * with `order_received` off, the customer gets the fixed text.
* **Tools:** every error code in sections 5 and 6.
* **Payment:** each method reaches the order. Change below, equal to, and above the total. A cart edit or a price change that raises the total above the amount clears the change. A new method clears the change. A cart with no method cannot become an order. `100` becomes 10,000 cents.
* **Prompt:** update the snapshot. The eval fails today when the assistant names a payment word (`PAYMENT_WORDS` in `packages/jobs/eval/cases.ts`). Replace that check with a check of the order's method and change. Add eval cases for each payment method, "cartão" with no type, change, a request for the Pix key, first contact, the full menu, Entrega by tap, `Alterar`, `Atendente`, and a typed confirmation. The eval still requires zero unconfirmed orders.
* **Real phone:** run the whole flow once on Android and once on iPhone before the rollout.

## Rollout

1. Check that production `backend-uatis` has interactive messages and the typing route. Both are on its `main`; this spec did not check the deployment.
2. In the restaurant's Uatis organization, turn off the Uatis AI agent and the auto-replies. Otherwise the customer can get two answers.
3. Ship section 3 (read taps) with migration 0038.
4. Ship the other sections. Set `MT_DASHBOARD_URL` on the api.
5. Try one restaurant first. Watch the `failed` messages, the fallback warnings, and the conversations in "Precisa de atendente".

To roll back, deploy the previous api version after step 3. It still reads taps, and the new columns can stay.

## Out of scope

* Menu items in WhatsApp lists, forms, and catalogs.
* Collecting a payment: Pix keys and QR codes, payment links, card data, and proof of payment.
* A setting for the methods a restaurant accepts. Every restaurant offers all four, as on the menu page.
* Meal vouchers (vale-refeição) and split payments.
* An address form.
* Buttons on automatic messages, and buttons that an attendant sends.
* Orders that staff place for a customer.
* Changes in `backend-uatis`.
