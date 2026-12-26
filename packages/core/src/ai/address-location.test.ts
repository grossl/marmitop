// covers FR-286, FR-287, FR-288, FR-289, FR-291
import { describe, expect, test } from "bun:test";

import { mapsUrl, toGeoPoint } from "../location";
import { encodeEscPos, renderOrderTicket } from "../ticket";
import { mapUatisMessage } from "../uatis-mapping";
import { addressDetailsFormFor, addressDetailsOf } from "./address-form";
import { addressQuestion, applyAddressAnswer, parseAddressTap } from "./address-location";
import { type AddressRules, addressKey, applyCartPatch, type CartState, emptyCart, missingCartFields } from "./cart";
import { renderOrderSummary } from "./summary";

const PIN = { latitude: -23.5505, longitude: -46.6333 };
const RULES: AddressRules = { method: "location", feesByNeighborhood: false };
const pin = (cart: CartState = emptyCart()) => applyAddressAnswer(cart, { kind: "location", ...PIN }, "location");
const details = (cart: CartState, bairro: string | null = null) =>
  applyAddressAnswer(cart, { kind: "details", numero: "342", complemento: "apto 12", bairro }, "location");
const addressMissing = (cart: CartState, rules = RULES) =>
  missingCartFields(cart, rules).filter((f) => !["items", "customer_name", "payment_method"].includes(f));
const inbound = (content: unknown) =>
  mapUatisMessage({
    id: "m1",
    direction: "in",
    content,
    status: { state: "received" },
    created_at: "2026-12-25T12:00:00Z",
  });
const formReply = (answers: object) => ({
  type: "data",
  kind: "interactive",
  data: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify(answers) } },
});

describe("coordinates", () => {
  test("need both parts, in range", () => {
    expect(toGeoPoint(-23.5, -46.6)).toEqual({ latitude: -23.5, longitude: -46.6 });
    for (const [a, b] of [
      [91, 0],
      [0, 181],
      [null, 1],
      ["1", 2],
      [Number.NaN, 1],
    ])
      expect(toGeoPoint(a, b)).toBeNull();
  });
  test("a shared location keeps its text and gives its coordinates", () => {
    const m = inbound({ type: "data", kind: "location", data: PIN });
    expect(m).toMatchObject({ contentType: "location", location: PIN, body: `📍 Localização\n${mapsUrl(PIN)}` });
    expect(inbound({ type: "data", kind: "location", data: { latitude: 200, longitude: 0 } }).location).toBeUndefined();
  });
});

describe("a pin in the cart (FR-286)", () => {
  test("replaces the whole address and means Entrega", () => {
    const old = applyCartPatch(emptyCart(), {
      fulfillment: "delivery",
      address: { logradouro: "Rua A", numero: "1", bairro: "Sul", complemento: "casa" },
    });
    const next = pin(old);
    expect(next).toMatchObject({ fulfillment: "delivery", location: PIN, address: { logradouro: null, numero: null } });
    expect(next.version).toBeGreaterThan(old.version);
  });
  test("changes nothing for Retirada or with the method `form`", () => {
    const pickup = applyCartPatch(emptyCart(), { fulfillment: "pickup" });
    expect(pin(pickup)).toBe(pickup);
    const cart = emptyCart();
    expect(applyAddressAnswer(cart, { kind: "location", ...PIN }, "form")).toBe(cart);
  });
  test("a typed street is another address and drops the pin", () => {
    const next = applyCartPatch(details(pin()), { address: { logradouro: "Rua B" } });
    expect(next.location).toBeNull();
    expect(next.address).toEqual({ logradouro: "Rua B", numero: null, bairro: null, complemento: null });
  });
  test("the details complete it, and without an address they change nothing", () => {
    expect(details(pin()).address).toEqual({ logradouro: null, numero: "342", complemento: "apto 12", bairro: null });
    const cart = emptyCart();
    expect(details(cart)).toBe(cart);
  });
});

describe("what is missing (FR-288, FR-289)", () => {
  const delivery = applyCartPatch(emptyCart(), { fulfillment: "delivery" });
  test("location, then number, then the confirmation", () => {
    expect(addressMissing(delivery)).toEqual(["location"]);
    expect(addressMissing(pin())).toEqual(["numero"]);
    const cart = details(pin());
    expect(addressMissing(cart)).toEqual(["address_confirmation"]);
    expect(addressMissing({ ...cart, addressConfirmed: addressKey(cart.address, cart.location) })).toEqual([]);
  });
  test("the neighborhood only when the fee depends on it", () => {
    const rules = { ...RULES, feesByNeighborhood: true };
    expect(addressMissing(details(pin()), rules)).toEqual(["bairro"]);
    expect(addressMissing(details(pin(), "Centro"), rules)).toEqual(["address_confirmation"]);
  });
  test("a changed number needs a new confirmation", () => {
    const cart = details(pin());
    const confirmed = { ...cart, addressConfirmed: addressKey(cart.address, cart.location) };
    expect(addressMissing(applyCartPatch(confirmed, { address: { numero: "9" } }))).toEqual(["address_confirmation"]);
  });
  test("a submitted full form counts as confirmed", () => {
    const form = { logradouro: "Rua B", numero: "2", bairro: "Centro", complemento: null };
    const next = applyAddressAnswer(details(pin()), form, "location");
    expect(next.location).toBeNull();
    expect(addressMissing(next)).toEqual([]);
  });
  test("the method `form` asks as before", () => {
    expect(addressMissing(delivery, { ...RULES, method: "form" })).toEqual(["logradouro", "numero", "bairro"]);
  });
});

describe("the address question (FR-288)", () => {
  test("a pin shows the link and the details; the button holds the key", () => {
    const cart = details(pin());
    const q = addressQuestion(cart, false);
    expect(q.body).toBe(`Entregar nesta localização?\n\n📍 ${mapsUrl(PIN)}\nNúmero: 342\nComplemento: apto 12`);
    const [ok, no] = q.interactive.kind === "buttons" ? q.interactive.buttons : [];
    expect([ok?.title, no?.title]).toEqual(["Sim, está certo", "Corrigir"]);
    expect(parseAddressTap(ok?.id ?? null)).toEqual({ kind: "ok", key: addressKey(cart.address, PIN) });
    expect(parseAddressTap(no?.id ?? null)).toEqual({ kind: "change" });
    expect(parseAddressTap("mt:pickup")).toBeNull();
  });
  test("a saved address has its own buttons, and every title fits WhatsApp's 20 characters", () => {
    const cart = details(pin());
    const titles = [true, false].flatMap((saved) => {
      const q = addressQuestion(cart, saved);
      return q.interactive.kind === "buttons" ? q.interactive.buttons.map((b) => b.title) : [];
    });
    expect(titles.slice(0, 2)).toEqual(["Sim, entregar aqui", "Outro endereço"]);
    expect(titles.every((t) => t.length <= 20)).toBe(true);
  });
});

describe("the short form (FR-287)", () => {
  const names = (n: readonly string[]) => addressDetailsFormFor(n).definition.fields.map((f) => f.name);
  test("asks for the neighborhood only with fees by neighborhood", () => {
    expect(names([])).toEqual(["mt_numero", "mt_complemento"]);
    expect(names(["Centro"])).toEqual(["mt_numero", "mt_complemento", "mt_bairro_lista", "mt_bairro"]);
    expect(names(["x".repeat(31)])).toEqual(["mt_numero", "mt_complemento", "mt_bairro"]);
  });
  test("different fields have different form names, and labels fit", () => {
    const forms = [[], ["Centro"], ["Sul"], ["x".repeat(31)]].map(addressDetailsFormFor);
    expect(new Set(forms.map((f) => f.name)).size).toBe(4);
    for (const f of forms) for (const field of f.definition.fields) expect(field.label.length).toBeLessThanOrEqual(20);
  });
  test("its reply is not a full address", () => {
    const m = inbound(formReply({ mt_numero: "sem número", mt_complemento: "", mt_bairro_lista: "centro" }));
    expect(m.addressForm).toBeUndefined();
    expect(m).toMatchObject({
      contentType: "form",
      replyId: "mt:address_details",
      addressDetails: { numero: "S/N", complemento: null, bairro: "Centro" },
    });
    expect(addressDetailsOf(formReply({ mt_rua: "Rua A", mt_numero: "1" }))).toBeNull();
    expect(addressDetailsOf(formReply({ other: "1" }))).toBeNull();
  });
});

describe("summary and ticket (FR-291)", () => {
  const cart = details(pin());
  test("the summary names the pin and links it", () => {
    const body = renderOrderSummary({
      total: { items: [], subtotalCents: 100, deliveryFeeCents: 0, totalCents: 100 },
      fulfillment: "delivery",
      address: cart.address,
      location: cart.location,
      payment: null,
    });
    expect(body).toContain(`Entrega: Localização no mapa, 342, apto 12\n📍 ${mapsUrl(PIN)}`);
  });
  test("the ticket prints the link as a QR code with the right data length", () => {
    const lines = renderOrderTicket({
      restaurantName: "R",
      timezone: "America/Sao_Paulo",
      code: "ORD-001",
      fulfillment: "delivery",
      source: "whatsapp",
      createdAt: new Date(0),
      customerName: "Ana",
      customerPhone: null,
      items: [],
      notes: null,
      ...cart.address,
      cidade: null,
      uf: null,
      cep: null,
      location: PIN,
      paymentMethod: "pix",
      changeForCents: null,
      subtotalCents: 0,
      deliveryFeeCents: 0,
      totalCents: 0,
    });
    expect(lines.map((l) => l.text)).toContain("Localização no mapa, 342 - apto 12");
    const qr = lines.find((l) => l.qr !== undefined);
    expect(qr?.qr).toBe(mapsUrl(PIN));
    const bytes = [...encodeEscPos([qr!])];
    const data = [...new TextEncoder().encode(mapsUrl(PIN))];
    const at = bytes.findIndex((_, i) => bytes.slice(i, i + 3).join() === "29,40,107" && bytes[i + 6] === 0x50);
    expect(bytes[at + 3]! + bytes[at + 4]! * 256).toBe(data.length + 3);
    expect(bytes.slice(at + 8, at + 8 + data.length)).toEqual(data);
  });
});
