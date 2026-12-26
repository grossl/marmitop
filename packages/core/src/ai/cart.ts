// AI cart rules (12.ai-order-assistant.md "Tools", FR-184, FR-185). Pure. The cart holds ids and
// quantities only; quoteCart prices it from menu rows through computeOrderTotal (ADR-006).

import type { PaymentMethod } from "../fiscal";
import type { DeliveryAddressMethod, GeoPoint } from "../location";
import type { Fulfillment } from "../order-status";
import { computeOrderTotal, type MenuItemForOrder, type OrderTotal } from "../order-total";
import { normalizeHouseNumber, shortHash } from "./address-form";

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
  /** The map pin of the address (FR-286). */
  readonly location: GeoPoint | null;
  /** The `addressKey` that the customer gave in this order, or confirmed (FR-288). */
  readonly addressConfirmed: string | null;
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
  | "location"
  | "address_confirmation"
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
  /** Undefined keeps the pin, unless `address` has another street. */
  readonly location?: GeoPoint | null;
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
    location: null,
    addressConfirmed: null,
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

/** FR-288: two addresses have the same key when their parts and their pin are equal. */
export function addressKey(address: CartAddress, location: GeoPoint | null): string {
  const parts = [address.logradouro, address.numero, address.bairro, address.complemento];
  return shortHash(
    JSON.stringify([
      ...parts.map((p) => p?.trim().toLocaleLowerCase("pt-BR") ?? null),
      location?.latitude ?? null,
      location?.longitude ?? null,
    ]),
  );
}

/** True when the patch names another street. A street typed over a pin is another address too (FR-286). */
function changesStreet(cart: CartState, patch: Partial<CartAddress>): boolean {
  const current = cart.address.logradouro;
  if (current === null) return cart.location !== null && clean(patch.logradouro) !== null;
  const street = patch.logradouro == null ? current : clean(patch.logradouro);
  return street?.toLocaleLowerCase("pt-BR") !== current.toLocaleLowerCase("pt-BR");
}

/** FR-276: null keeps a field, blank text clears it, and a new street drops the fields of the old one. */
function patchAddress(current: CartAddress, patch: Partial<CartAddress>, moved: boolean): CartAddress {
  const street = patch.logradouro == null ? current.logradouro : clean(patch.logradouro);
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
  const next = applyCartPatch(
    { ...cart, address: EMPTY_ADDRESS, location: null, version: cart.version },
    { fulfillment: "delivery", address },
  );
  // FR-288: the customer just wrote this address, so nobody asks again.
  return { ...next, addressConfirmed: addressKey(next.address, null) };
}

export function applyCartPatch(cart: CartState, patch: CartPatch): CartState {
  const moved = patch.address != null && changesStreet(cart, patch.address);
  const address = patch.address == null ? cart.address : patchAddress(cart.address, patch.address, moved);
  const paymentMethod = patch.paymentMethod ?? cart.paymentMethod;
  const cash = paymentMethod === "dinheiro";
  const change = patch.change ?? null;
  const location = patch.location !== undefined ? patch.location : moved ? null : cart.location;
  // FR-288: a correction of an address that the customer gave or confirmed is not asked again.
  const known = cart.addressConfirmed !== null && cart.addressConfirmed === addressKey(cart.address, cart.location);
  const next: CartState = {
    lines: patch.lines == null ? cart.lines : patch.lines.map((l) => ({ ...l, notes: clean(l.notes) })),
    fulfillment: patch.fulfillment ?? cart.fulfillment,
    address,
    location,
    addressConfirmed: known ? addressKey(address, location) : cart.addressConfirmed,
    customerName: isCustomerName(patch.customerName) ? clean(patch.customerName) : cart.customerName,
    paymentMethod,
    changeAnswered: cash && (change !== null || cart.changeAnswered),
    changeForCents: !cash ? null : change !== null ? (change.needed ? change.amountCents : null) : cart.changeForCents,
    version: cart.version,
  };
  const changed = JSON.stringify({ ...next, version: 0 }) !== JSON.stringify({ ...cart, version: 0 });
  return changed ? { ...next, version: cart.version + 1 } : cart;
}

/** What the restaurant needs in a delivery address. */
export interface AddressRules {
  readonly method: DeliveryAddressMethod;
}

/** FR-289: a pin needs no street, and a neighborhood only for the fee. FR-288: `location` asks about a saved address. */
function missingAddressFields(cart: CartState, rules: AddressRules): CartField[] {
  const { address, location } = cart;
  if (rules.method === "location" && location === null && address.logradouro === null) return ["location"];
  const missing: CartField[] = [];
  if (location === null && address.logradouro === null) missing.push("logradouro");
  if (address.numero === null) missing.push("numero");
  if (address.bairro === null && location === null) missing.push("bairro");
  if (rules.method === "location" && missing.length === 0 && cart.addressConfirmed !== addressKey(address, location))
    missing.push("address_confirmation");
  return missing;
}

const FORM_RULES: AddressRules = { method: "form" };

export function missingCartFields(cart: CartState, rules: AddressRules = FORM_RULES): CartField[] {
  const missing: CartField[] = [];
  if (cart.lines.length === 0) missing.push("items");
  if (!isCustomerName(cart.customerName)) missing.push("customer_name");
  if (cart.fulfillment === null) missing.push("fulfillment");
  if (cart.fulfillment === "delivery") missing.push(...missingAddressFields(cart, rules));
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
