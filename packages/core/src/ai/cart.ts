// AI cart rules (12.ai-order-assistant.md "Tools", FR-184, FR-185). Pure. The cart holds ids and
// quantities only; quoteCart prices it from menu rows through computeOrderTotal (ADR-006).

import type { PaymentMethod } from "../fiscal";
import type { Fulfillment } from "../order-status";
import { normalizeHouseNumber } from "./address-form";
import { computeOrderTotal, type MenuItemForOrder, type OrderTotal } from "../order-total";

export interface CartLine {
  readonly menuItemId: string;
  readonly sizeId: string | null;
  readonly quantity: number;
  readonly notes: string | null;
}

export interface CartAddress {
  readonly logradouro: string | null;
  readonly numero: string | null;
  readonly bairro: string | null;
  readonly complemento: string | null;
}

export interface CartState {
  readonly lines: readonly CartLine[];
  readonly fulfillment: Fulfillment | null;
  readonly address: CartAddress;
  readonly customerName: string | null;
  readonly paymentMethod: PaymentMethod | null;
  /** False: change was not asked yet. True with a null amount: no change needed (FR-274). */
  readonly changeAnswered: boolean;
  readonly changeForCents: number | null;
  readonly version: number;
}

export type CartField =
  | "items"
  | "customer_name"
  | "fulfillment"
  | "logradouro"
  | "numero"
  | "bairro"
  | "payment_method"
  | "change";

export interface CartChange {
  readonly needed: boolean;
  /** The note the customer pays with. */
  readonly amountCents: number | null;
}

export interface CartPatch {
  readonly lines?: readonly CartLine[] | null;
  readonly fulfillment?: Fulfillment | null;
  readonly address?: Partial<CartAddress> | null;
  readonly customerName?: string | null;
  readonly paymentMethod?: PaymentMethod | null;
  /** Validate with `checkCartChange` first. */
  readonly change?: CartChange | null;
}

const EMPTY_ADDRESS: CartAddress = { logradouro: null, numero: null, bairro: null, complemento: null };

export function emptyCart(): CartState {
  return {
    lines: [],
    fulfillment: null,
    address: EMPTY_ADDRESS,
    customerName: null,
    paymentMethod: null,
    changeAnswered: false,
    changeForCents: null,
    version: 1,
  };
}

const clean = (v: string | null | undefined): string | null => {
  const t = v?.trim();
  return t ? t : null;
};

/** FR-275: a name has at least one letter. A phone or an emoji is not a name. */
export function isCustomerName(value: string | null | undefined): value is string {
  return value != null && /\p{L}/u.test(value);
}

/** FR-276: null keeps a field, blank text clears it, and a new street drops the fields of the old one. */
function patchAddress(current: CartAddress, patch: Partial<CartAddress>): CartAddress {
  const street = patch.logradouro == null ? current.logradouro : clean(patch.logradouro);
  const moved =
    current.logradouro !== null && street?.toLocaleLowerCase("pt-BR") !== current.logradouro.toLocaleLowerCase("pt-BR");
  const base = moved ? EMPTY_ADDRESS : current;
  const pick = (value: string | null | undefined, kept: string | null) => (value == null ? kept : clean(value));
  return {
    logradouro: street,
    numero: normalizeHouseNumber(pick(patch.numero, base.numero)),
    bairro: pick(patch.bairro, base.bairro),
    complemento: pick(patch.complemento, base.complemento),
  };
}

/** FR-278: form answers replace the whole address and mean Entrega. */
export function applyAddressForm(cart: CartState, address: CartAddress): CartState {
  return applyCartPatch(
    { ...cart, address: EMPTY_ADDRESS, version: cart.version },
    { fulfillment: "delivery", address },
  );
}

export function applyCartPatch(cart: CartState, patch: CartPatch): CartState {
  const address = patch.address == null ? cart.address : patchAddress(cart.address, patch.address);
  const paymentMethod = patch.paymentMethod ?? cart.paymentMethod;
  const cash = paymentMethod === "dinheiro";
  const change = patch.change ?? null;
  const next: CartState = {
    lines: patch.lines == null ? cart.lines : patch.lines.map((l) => ({ ...l, notes: clean(l.notes) })),
    fulfillment: patch.fulfillment ?? cart.fulfillment,
    address,
    customerName: isCustomerName(patch.customerName) ? clean(patch.customerName) : cart.customerName,
    paymentMethod,
    changeAnswered: cash && (change !== null || cart.changeAnswered),
    changeForCents: !cash ? null : change !== null ? (change.needed ? change.amountCents : null) : cart.changeForCents,
    version: cart.version,
  };
  const changed = JSON.stringify({ ...next, version: 0 }) !== JSON.stringify({ ...cart, version: 0 });
  return changed ? { ...next, version: cart.version + 1 } : cart;
}

export function missingCartFields(cart: CartState): CartField[] {
  const missing: CartField[] = [];
  if (cart.lines.length === 0) missing.push("items");
  if (!isCustomerName(cart.customerName)) missing.push("customer_name");
  if (cart.fulfillment === null) missing.push("fulfillment");
  if (cart.fulfillment === "delivery") {
    if (cart.address.logradouro === null) missing.push("logradouro");
    if (cart.address.numero === null) missing.push("numero");
    if (cart.address.bairro === null) missing.push("bairro");
  }
  if (cart.paymentMethod === null) missing.push("payment_method");
  if (cart.paymentMethod === "dinheiro" && !cart.changeAnswered) missing.push("change");
  return missing;
}

export function quoteCart(input: {
  readonly cart: CartState;
  readonly menu: readonly MenuItemForOrder[];
  readonly deliveryFeeCents: number;
  readonly weekday: number;
}): OrderTotal {
  if (input.cart.lines.length === 0) return { items: [], subtotalCents: 0, deliveryFeeCents: 0, totalCents: 0 };
  return computeOrderTotal({
    lines: input.cart.lines.map((l) => ({
      menuItemId: l.menuItemId,
      sizeId: l.sizeId,
      qty: l.quantity,
      notes: l.notes,
    })),
    menu: input.menu,
    fulfillment: input.cart.fulfillment ?? "pickup",
    deliveryFeeCents: input.deliveryFeeCents,
    weekday: input.weekday,
  });
}

export function checkCartChange(
  method: PaymentMethod | null,
  change: CartChange | null,
): "change_not_cash" | "change_amount_required" | null {
  if (change === null) return null;
  if (method !== "dinheiro") return "change_not_cash";
  return change.needed && change.amountCents === null ? "change_amount_required" : null;
}

/** FR-274: a total above the stored amount clears the answer, so `missing` reports `change` again. */
export function dropShortChange(cart: CartState, totalCents: number): CartState {
  if (cart.changeForCents === null || cart.changeForCents >= totalCents) return cart;
  return { ...cart, changeAnswered: false, changeForCents: null, version: cart.version + 1 };
}
