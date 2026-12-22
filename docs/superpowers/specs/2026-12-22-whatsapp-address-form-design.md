# Address form and customer name in the WhatsApp order — design

**Status:** approved in chat · 2026-12-22 · ADR-049

## Goal

A first order always has the customer's name. A delivery order always has street, number, and neighborhood. The customer fills in the address once, in a form inside WhatsApp.

## Flow

1. The assistant greets the customer and asks for the name when none is saved.
2. The customer chooses items, then taps `Entrega`.
3. With a complete saved address, no form goes out. The summary shows the address.
4. Without an address, the assistant sends the form. The button is `Informar endereço`.
5. The customer fills in the form and taps `Enviar endereço`. The cart takes the answers.
6. The assistant asks for the payment, sends the summary, and waits for the confirmation.

## Form

| Name | Label | Required |
|---|---|---|
| `mt_rua` | Rua ou avenida | yes |
| `mt_numero` | Número | yes |
| `mt_bairro` | Bairro | yes |
| `mt_complemento` | Complemento | no |

## Rules

* **Name:** `missing` has `customer_name` until the cart or the customer has a name with at least one letter. The assistant asks again before the summary. A saved name is never replaced.
* **Number:** `missing` has `numero` for Entrega. "Sem número" is stored as `S/N`.
* **Partial address:** null address fields in `update_cart` keep their value. A new street clears the fields that belong to the old one.
* **Form answers replace the whole address** and set Entrega. They raise the cart version, so an old `Confirmar` button is out of date.
* **After a placed order**, form answers change no order. The text stays in the conversation, and the assistant hands off.
* **Fallback:** the send job sends the text alone when the form cannot be found, created, or sent (`404`, `422`). When WhatsApp fails the form later, and the customer has not written since, the same text goes out once.
* **Inbox:** the answers show as readable text.
* **Privacy:** no log holds an address or a name.

## Out of scope

Map pins to addresses, a pre-filled form, a form for Retirada, and delivery areas.
