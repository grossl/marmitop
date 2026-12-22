# Delivery fee by neighborhood — design

Decision: ADR-050. Requirements: FR-280 to FR-284.

## Settings

Configurações → Restaurante gets the card "Taxas por bairro", below "Preferências de pedidos". Each row has a neighborhood and a fee. The admin adds, changes, and removes rows, and saves the whole list. Limits: 200 rows, 60 characters a name, no repeated name.

## Rule

`deliveryFeeFor(settings, bairro)`:

| list | neighborhood | fee |
|---|---|---|
| empty | any | `delivery_fee_cents` |
| has rows | in the list | the fee of the row |
| has rows | not in the list | `delivery_fee_cents` |
| has rows | not known yet | unknown (`null`) |

Two names are equal when their keys are equal. The key has no case, accents, or punctuation: "Vila Nova", "vila nova", and "VILA-NOVA" have the key `vila-nova`.

## Where it applies

* **Order creation** (`createOrderInTx`): the neighborhood of the order address. An order keeps the fee it was created with.
* **Assistant:** `update_cart` returns no fee and no total while the neighborhood is unknown. The summary shows the fee. The restaurant block lists the fees, so the assistant can answer questions about them.
* **Address form:** a list of the neighborhoods and "Outro bairro", with a text field for another one. The option id is the key of the name.
* **Online menu:** a select with the neighborhoods and "Outro bairro".
* **New order screen:** suggestions while the attendant types.

## Errors

* "Outro bairro" with no text: `bairro` stays empty, and the assistant asks for it.
* A neighborhood removed after the form went out: the default fee applies.
* The form cannot be sent: the text fallback of FR-279.
