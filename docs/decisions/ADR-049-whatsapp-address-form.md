# ADR-049 — A WhatsApp form for the delivery address

**Status:** accepted · 2026-12-22 · amends ADR-048

## Question

The assistant asks for the address in text. Customers send it in parts, or send a map pin with no street. Orders were created with no house number and no customer name. How does the assistant get a complete address and a name?

## Options

1. **A form for the address.** WhatsApp opens four fields in the chat. Uatis already creates, publishes, and sends forms.
2. **Turn a map pin into a street.** It needs a paid or limited outside service, and the customer still types the number.
3. **Text only, with stricter rules.** No new parts, but more messages.

## Choice

Option 1, with option 3 as the fallback.

* `reply_with_buttons` gains the set `address`. The server owns the form: its fields, labels, and button.
* The send job finds the form in the restaurant's Uatis organization by name, and creates it when it is missing. Marmitop stores no form id, so a new Uatis connection needs no repair.
* The answers arrive in the inbound message (`nfm_reply`). The ingest stores them in `messages.form_answers`. The next turn copies them to the cart before the model runs, then clears the column. The model does not rewrite them.
* When the form cannot go out, the customer gets the same text without it, and types the address.
* `numero` and `customer_name` are now required cart fields. The name stays in the chat, because Retirada needs it too and a form cannot be pre-filled.

## Consequences

* Migration 0039 adds `messages.form_answers`.
* Creating the form needs an admin key in Uatis. With a member key, the assistant asks in text.
* `backend-uatis` does not change.
* A map pin gives no address. The assistant answers it with the form. Option 2 can come later.
