# ADR-048 — Buttons in the WhatsApp order

**Status:** accepted · 2026-12-21 · amends ADR-025

## Question

The assistant takes orders in text only, and never asks how the customer pays. How do buttons and the payment method enter the chat order?

## Options

1. **Buttons from the server, picked by the model.** The model chooses one of four fixed sets. The server writes ids, titles, and links.
2. **Buttons written by the model.** More freedom. The model can invent an id, a price, or a URL.
3. **A WhatsApp form or catalog.** One screen for the whole order. A second menu to keep in step, and limits of 10 rows.

## Choice

Option 1.

* `reply_with_buttons` offers `fulfillment`, `payment`, `change`, or `menu`. The summary carries `Confirmar`, `Alterar`, and `Atendente`.
* A `Confirmar` tap runs in the `mt_ai_turns` job, before the model. Its id holds the cart id and version, so an old button never creates an order.
* A tap that creates the order uses no `ai.reply`.
* An assistant order needs a payment method. The assistant asks for it before the summary. This replaces the "Payment method" part of ADR-025 Decision 2.
* Marmitop records the method. It collects no payment.
* There is no new setting. Text stays as the fallback.

## Consequences

* Migration 0038 adds `messages.interactive`, `messages.reply_id`, and the payment columns of `ai_carts`.
* `MT_DASHBOARD_URL` is a new optional variable of the api. Without it, the assistant sends no menu link.
* `backend-uatis` does not change. When it refuses the buttons, the same text goes out alone.
* Orders created before this release can still have `payment_method = null`.
