# ADR-052 — Delivery address by location

**Status:** accepted · 2026-12-25 · amends ADR-037, ADR-049

## Question

Some customers send a map pin faster than they type an address, and some places have no good street address. ADR-049 answers a pin with the address form. How can a restaurant take the pin as the address?

## Options

1. **The pin is the address.** The customer adds the number and the complement. Marmitop stores the coordinates.
2. **Turn the pin into a street.** An outside service (OpenCage, Google) finds the street and the neighborhood. It costs money, and the customer still checks the result.
3. **Keep the form only.**

## Choice

Option 1, as a setting. Option 2 can come later: the stored coordinates are its input.

* `restaurant_settings.delivery_address_method` is `form` (default) or `location`. `form` works as before.
* With `location`, the assistant asks for the location in text. `backend-uatis` cannot send WhatsApp's location request button, and it does not change here.
* The pin arrives as an inbound message. The ingest stores its coordinates in `messages.form_answers`, as it does for form answers. The next turn copies them to the cart before the model runs.
* A short form asks for the number and the complement, both optional. It does not ask for the neighborhood.
* The customer confirms a saved address once per order. An address that the customer gives in the same order needs no question, and the summary shows it (changed on 2026-12-25: the owner found the question after a fresh location redundant). The server writes that message and its buttons. The confirmation holds a key of the address, so a changed address needs a new one. A correction of a known address keeps it known.
* An order with coordinates needs no street and no neighborhood. Staff set its delivery fee (ADR-053).
* A confirmed pin replaces the whole saved address when the order is created. The parts of two addresses never mix.
* The ticket prints the map link as a QR code, because a courier cannot tap paper.

## Consequences

* Migration 0042 adds coordinates to `customers`, `orders`, and `ai_carts`, the setting, and the confirmation columns. It relaxes `orders_delivery_address`.
* An invoice for such an order still needs a street. "Emitir NF" asks for it.
* Nothing checks the distance or the city of a pin. The customer, who reads the summary, and the team are the checks.
* A returning customer taps once more per order.
* A live location has no coordinates in the WhatsApp API. The assistant sends the address form.
* The print app needs an update to print the QR code. An older one prints the number and the complement only.
