# ADR-053 — Staff set the delivery fee of an order to a map location

Status: accepted

## Context

A map location has no neighborhood (ADR-052), so the fee by neighborhood (ADR-050) cannot apply. The fixed fee would charge a far address too little. The owner wants staff to decide the fee in this first version.

## Options

1. **Ask the customer for the neighborhood.** The owner refused it: after the location, the customer answers only the number and the complement.
2. **Charge the fixed fee.** Wrong for far addresses, and the customer sees a value that may change.
3. **Leave the fee open, and let staff set it.** The customer sees "A confirmar".

## Decision

Option 3.

* An order with a map location, in a restaurant with the address method `Localização`, starts with `delivery_fee_pending`. Its fee is 0, and its total is the items only. This holds for every way to create an order.
* The summary, and the message that says the order was received or confirmed, say "Taxa de entrega: A confirmar".
* Staff set the fee in the order details, before or after they confirm the order. They can correct it later.
* The fee is locked while an invoice is active. An order with a pending fee gets no invoice.
* A typed address keeps the fee by neighborhood.

## Consequences

* Migration 0043 adds the column.
* Finance and reports count the items only until staff set the fee. The board shows "Frete a confirmar" on such an order.
* A larger total can exceed the amount that the customer pays with in cash. The change is then cleared, and the dashboard tells staff to agree on it with the customer.
* The system does not message the customer when staff set the fee. Staff tell the customer in the conversation.
* The ticket usually prints before the fee exists, and says "A confirmar". A print app older than this change prints R$ 0,00.
