// The customer-facing name of each payment method: the menu message, the chat order, and the ticket.

import type { PaymentMethod } from "./fiscal";

export const PAYMENT_LABELS: Readonly<Record<PaymentMethod, string>> = {
  pix: "Pix",
  dinheiro: "Dinheiro",
  cartao_credito: "Cartão de crédito",
  cartao_debito: "Cartão de débito",
};
