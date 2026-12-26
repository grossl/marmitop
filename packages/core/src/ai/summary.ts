// The order summary the customer confirms (FR-186). Server-rendered: the model never writes it.

import { FEE_PENDING_LABEL } from "../delivery-fee";
import type { PaymentMethod } from "../fiscal";
import { type GeoPoint, mapsUrl, PIN_LABEL } from "../location";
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
  readonly location?: GeoPoint | null;
  /** FR-292: staff set the fee later, and `total` holds the items only. */
  readonly feePending?: boolean;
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
  const feePending = input.fulfillment === "delivery" && input.feePending === true;
  if (feePending) lines.push(`Taxa de entrega — ${FEE_PENDING_LABEL}`);
  else if (input.fulfillment === "delivery" && input.total.deliveryFeeCents > 0) {
    lines.push(`Taxa de entrega — ${formatBRL(input.total.deliveryFeeCents)}`);
  }
  lines.push(`*Total: ${formatBRL(input.total.totalCents)}${feePending ? " + taxa de entrega" : ""}*`);
  if (input.fulfillment === "delivery") {
    const location = input.location ?? null;
    const address =
      input.address.logradouro === null && location !== null
        ? { ...input.address, logradouro: PIN_LABEL }
        : input.address;
    lines.push(`Entrega: ${formatAddressLine(address)}`);
    if (location !== null) lines.push(`📍 ${mapsUrl(location)}`);
  } else lines.push("Retirada no restaurante");
  if (input.payment !== null) lines.push(paymentLine(input.payment));
  lines.push("", "Posso confirmar o pedido?");
  return lines.join("\n");
}
