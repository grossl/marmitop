// The order summary the customer confirms (FR-186). Server-rendered: the model never writes it.

import type { PaymentMethod } from "../fiscal";
import { formatBRL } from "../money";
import type { Fulfillment } from "../order-status";
import type { OrderTotal } from "../order-total";
import { PAYMENT_LABELS } from "../payment-labels";
import type { CartAddress } from "./cart";

export interface SummaryPayment {
  readonly method: PaymentMethod;
  /** For `dinheiro`: the note the customer pays with, or null for no change. */
  readonly changeForCents: number | null;
}

export interface SummaryInput {
  readonly total: OrderTotal;
  readonly fulfillment: Fulfillment;
  readonly address: CartAddress;
  readonly payment: SummaryPayment | null;
}

function paymentLine(p: SummaryPayment): string {
  const label = `Pagamento: ${PAYMENT_LABELS[p.method]}`;
  if (p.method !== "dinheiro") return label;
  return `${label} (${p.changeForCents === null ? "sem troco" : `troco para ${formatBRL(p.changeForCents)}`})`;
}

export function formatAddressLine(a: CartAddress): string {
  const street = [a.logradouro, a.numero, a.complemento].filter((p): p is string => p !== null).join(", ");
  return a.bairro ? `${street} — ${a.bairro}` : street;
}

export function renderOrderSummary(input: SummaryInput): string {
  const lines = ["Seu pedido:"];
  for (const it of input.total.items) {
    const name = it.sizeName ? `${it.name} (${it.sizeName})` : it.name;
    lines.push(`${it.qty}x ${name} — ${formatBRL(it.lineTotalCents)}`);
    if (it.notes) lines.push(`   obs: ${it.notes}`);
  }
  if (input.fulfillment === "delivery" && input.total.deliveryFeeCents > 0) {
    lines.push(`Taxa de entrega — ${formatBRL(input.total.deliveryFeeCents)}`);
  }
  lines.push(`*Total: ${formatBRL(input.total.totalCents)}*`);
  lines.push(
    input.fulfillment === "delivery" ? `Entrega: ${formatAddressLine(input.address)}` : "Retirada no restaurante",
  );
  if (input.payment !== null) lines.push(paymentLine(input.payment));
  lines.push("", "Posso confirmar o pedido?");
  return lines.join("\n");
}
