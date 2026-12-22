// covers FR-275, FR-276, FR-278, FR-273, FR-274, FR-184, FR-185
import { describe, expect, test } from "bun:test";

import { formatBRL } from "../money";
import type { MenuItemForOrder } from "../order-total";
import {
  applyAddressForm,
  applyCartPatch,
  checkCartChange,
  dropShortChange,
  emptyCart,
  missingCartFields,
  quoteCart,
} from "./cart";

const menu: MenuItemForOrder[] = [
  {
    id: "frango",
    kind: "meal",
    name: "Marmita de Frango",
    priceCents: 2000,
    available: true,
    availableWeekdays: [0, 1, 2, 3, 4, 5, 6],
    sizes: [
      { id: "g", name: "Grande", priceCents: 2200 },
      { id: "p", name: "Pequena", priceCents: 1800 },
    ],
  },
  {
    id: "coca",
    kind: "drink",
    name: "Coca-Cola Lata",
    priceCents: 600,
    available: true,
    availableWeekdays: [1],
    sizes: [],
  },
];

describe("missingCartFields", () => {
  test("an empty cart misses items and fulfillment", () => {
    expect(missingCartFields(emptyCart())).toEqual(["items", "customer_name", "fulfillment", "payment_method"]);
  });
  test("delivery needs a name, logradouro, numero, and bairro (FR-275, FR-276)", () => {
    const cart = applyCartPatch(emptyCart(), {
      lines: [{ menuItemId: "frango", sizeId: "g", quantity: 1, notes: null }],
      fulfillment: "delivery",
    });
    expect(missingCartFields(cart)).toEqual(["customer_name", "logradouro", "numero", "bairro", "payment_method"]);
    const full = applyCartPatch(cart, {
      customerName: "Ana",
      address: { logradouro: "Rua das Flores", numero: "sem número", bairro: "Centro" },
    });
    expect(full.address.numero).toBe("S/N");
    expect(missingCartFields(full)).toEqual(["payment_method"]);
  });
  test("pickup needs no address", () => {
    const cart = applyCartPatch(emptyCart(), {
      lines: [{ menuItemId: "frango", sizeId: "g", quantity: 1, notes: null }],
      fulfillment: "pickup",
      customerName: "Ana",
    });
    expect(missingCartFields(cart)).toEqual(["payment_method"]);
  });
});

describe("applyCartPatch", () => {
  test.each(["+5511999990000", "👍", "  "])("%p is not a name", (customerName) => {
    expect(applyCartPatch(emptyCart(), { customerName }).customerName).toBeNull();
    const named = applyCartPatch(emptyCart(), { customerName: "Ana" });
    expect(applyCartPatch(named, { customerName }).customerName).toBe("Ana");
  });

  const home = { logradouro: "Rua A", numero: "10", bairro: "Centro", complemento: "Apto 1" };

  test("null address fields keep their value (FR-276)", () => {
    const cart = applyCartPatch(emptyCart(), { address: home });
    const next = applyCartPatch(cart, {
      address: { logradouro: "rua a", numero: "12", bairro: null, complemento: null },
    });
    expect(next.address).toEqual({ ...home, logradouro: "rua a", numero: "12" });
  });

  test("a new street drops the number, neighborhood, and complement of the old one", () => {
    const cart = applyCartPatch(emptyCart(), { address: home });
    const next = applyCartPatch(cart, {
      address: { logradouro: "Rua B", numero: null, bairro: null, complemento: null },
    });
    expect(next.address).toEqual({ logradouro: "Rua B", numero: null, bairro: null, complemento: null });
  });

  test("form answers replace the address, set Entrega, and raise the version (FR-278)", () => {
    const cart = applyCartPatch(emptyCart(), { address: home, fulfillment: "pickup" });
    const next = applyAddressForm(cart, { ...home, complemento: null });
    expect(next).toMatchObject({ fulfillment: "delivery", address: { ...home, complemento: null } });
    expect(next.version).toBeGreaterThan(cart.version);
  });

  test("raises the version only when something changes", () => {
    const a = applyCartPatch(emptyCart(), { fulfillment: "pickup" });
    expect(a.version).toBe(2);
    expect(applyCartPatch(a, { fulfillment: "pickup" }).version).toBe(2);
    expect(applyCartPatch(a, {}).version).toBe(2);
  });
  test("null fields in a patch mean no change; lines replace the whole list", () => {
    const a = applyCartPatch(emptyCart(), { lines: [{ menuItemId: "frango", sizeId: "g", quantity: 2, notes: null }] });
    const b = applyCartPatch(a, { lines: null, fulfillment: null, address: null, customerName: null });
    expect(b).toEqual(a);
    const c = applyCartPatch(a, { lines: [{ menuItemId: "coca", sizeId: null, quantity: 1, notes: null }] });
    expect(c.lines.map((l) => l.menuItemId)).toEqual(["coca"]);
  });
  test("address merges field by field and trims; blank text clears", () => {
    const a = applyCartPatch(emptyCart(), { address: { logradouro: " Rua A ", bairro: "Centro" } });
    const b = applyCartPatch(a, { address: { numero: "120", bairro: "  " } });
    expect(b.address).toEqual({ logradouro: "Rua A", numero: "120", bairro: null, complemento: null });
  });
});

describe("quoteCart", () => {
  test("prices come from the menu; the fee applies to delivery only", () => {
    const lines = [{ menuItemId: "frango", sizeId: "g", quantity: 2, notes: null }];
    const delivery = quoteCart({
      cart: applyCartPatch(emptyCart(), { lines, fulfillment: "delivery" }),
      menu,
      deliveryFeeCents: 500,
      weekday: 1,
    });
    expect([delivery.subtotalCents, delivery.deliveryFeeCents, delivery.totalCents]).toEqual([4400, 500, 4900]);
    const pickup = quoteCart({
      cart: applyCartPatch(emptyCart(), { lines, fulfillment: "pickup" }),
      menu,
      deliveryFeeCents: 500,
      weekday: 1,
    });
    expect(pickup.totalCents).toBe(4400);
  });
  test("no fulfillment yet quotes without a fee", () => {
    const cart = applyCartPatch(emptyCart(), {
      lines: [{ menuItemId: "frango", sizeId: "p", quantity: 1, notes: null }],
    });
    expect(quoteCart({ cart, menu, deliveryFeeCents: 500, weekday: 1 }).totalCents).toBe(1800);
  });
  test("an empty cart quotes zero", () => {
    expect(quoteCart({ cart: emptyCart(), menu, deliveryFeeCents: 500, weekday: 1 }).totalCents).toBe(0);
  });
  test("an item off today's weekday is rejected by computeOrderTotal", () => {
    const cart = applyCartPatch(emptyCart(), {
      lines: [{ menuItemId: "coca", sizeId: null, quantity: 1, notes: null }],
    });
    expect(() => quoteCart({ cart, menu, deliveryFeeCents: 0, weekday: 3 })).toThrow();
  });
  test("formatBRL is the money format the tools use", () => {
    expect(formatBRL(4900)).toContain("49,00");
  });
});

describe("payment (FR-273, FR-274)", () => {
  const cash = applyCartPatch(emptyCart(), { paymentMethod: "dinheiro" });
  const with100 = applyCartPatch(cash, { change: { needed: true, amountCents: 10_000 } });

  test("cash needs a change answer; the other methods do not", () => {
    expect(missingCartFields(cash)).toContain("change");
    expect(missingCartFields(with100)).not.toContain("change");
    expect(missingCartFields(applyCartPatch(cash, { change: { needed: false, amountCents: null } }))).not.toContain(
      "change",
    );
    const pix = applyCartPatch(emptyCart(), { paymentMethod: "pix" });
    expect(missingCartFields(pix)).toEqual(["items", "customer_name", "fulfillment"]);
  });
  test("another method clears the change", () => {
    expect(applyCartPatch(with100, { paymentMethod: "pix" })).toMatchObject({
      paymentMethod: "pix",
      changeAnswered: false,
      changeForCents: null,
    });
  });
  test("each payment change raises the version; null keeps the values", () => {
    expect(cash.version).toBe(2);
    expect(with100.version).toBe(3);
    expect(applyCartPatch(with100, { paymentMethod: null, change: null })).toEqual(with100);
  });
  test("checkCartChange", () => {
    expect(checkCartChange("pix", { needed: false, amountCents: null })).toBe("change_not_cash");
    expect(checkCartChange(null, { needed: true, amountCents: 100 })).toBe("change_not_cash");
    expect(checkCartChange("dinheiro", { needed: true, amountCents: null })).toBe("change_amount_required");
    expect(checkCartChange("dinheiro", { needed: true, amountCents: 100 })).toBeNull();
    expect(checkCartChange("dinheiro", { needed: false, amountCents: null })).toBeNull();
    expect(checkCartChange("pix", null)).toBeNull();
  });
  test("dropShortChange clears an amount below the total, and keeps an equal one", () => {
    expect(dropShortChange(with100, 10_000)).toBe(with100);
    expect(dropShortChange(with100, 10_001)).toMatchObject({
      paymentMethod: "dinheiro",
      changeAnswered: false,
      changeForCents: null,
      version: 4,
    });
  });
});
