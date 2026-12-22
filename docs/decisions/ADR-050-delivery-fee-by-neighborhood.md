# ADR-050 — Delivery fee by neighborhood

**Status:** accepted · 2026-12-22 · amends ADR-049

## Question

A restaurant charges a different delivery fee for each neighborhood. Today it has one fee for all deliveries. Where do the fees live, and who picks the fee of an order?

## Options

1. **A list in Configurações.** The server finds the fee by the neighborhood of the address.
2. **Text in "Instruções extras".** The assistant reads it. The order total does not, so the customer hears one fee and pays another. The online menu and manual orders never see it.
3. **A fee by distance or by map area.** It needs geocoding, and this restaurant does not price that way.

## Choice

Option 1.

* `restaurant_settings.delivery_fees` holds the list as jsonb. The app reads and writes the whole list with the other order settings, so a table brings nothing.
* `delivery_fee_cents` stays. It is the fee for a neighborhood that is not in the list, and for every delivery when the list is empty.
* `deliveryFeeFor` in `packages/core` is the only rule. It compares names without case, accents, or punctuation. The assistant, the online menu, manual orders, and the public API all use it.
* The address form shows the list and "Outro bairro". WhatsApp allows 20 options of 30 characters. A longer list or a longer name gives the form with a typed neighborhood.
* A published form cannot change. The form name holds a hash of the names, so a new list makes a new form in Uatis. A new price alone does not.

## Consequences

* Migration 0040 adds the column and replaces `mt.public_menu`.
* A neighborhood the customer misspells gets the default fee. The assistant uses the name from the list when the customer clearly means it, and the summary shows the fee before the customer confirms.
* Old forms stay in Uatis. An answer from an old form still works.
* `backend-uatis` does not change.
