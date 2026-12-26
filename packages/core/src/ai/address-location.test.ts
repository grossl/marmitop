// covers FR-286, FR-287, FR-288, FR-289, FR-291, FR-292, FR-293
import { describe, expect, test } from "bun:test";

import { isFeePending } from "../delivery-fee";
import { mapsUrl, toGeoPoint } from "../location";
import { formatBRL } from "../money";
import { encodeEscPos, renderOrderTicket } from "../ticket";
import { mapUatisMessage } from "../uatis-mapping";
import { ADDRESS_DETAILS_FORM, addressDetailsOf } from "./address-form";
import { addressQuestion, applyAddressAnswer, parseAddressTap } from "./address-location";
import { type AddressRules, addressKey, applyCartPatch, type CartState, emptyCart, missingCartFields } from "./cart";
import { renderOrderSummary } from "./summary";

const PIN = { latitude: -23.5505, longitude: -46.6333 };
const RULES: AddressRules = { method: "location" };
const pin = (cart: CartState = emptyCart()) => applyAddressAnswer(cart, { kind: "location", ...PIN }, "location");
const details = (cart: CartState) =>
  applyAddressAnswer(cart, { kind: "details", numero: "342", complemento: "apto 12" }, "location");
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
  test("location, then number, and no question about a place just sent", () => {
    expect(addressMissing(delivery)).toEqual(["location"]);
    expect(addressMissing(pin())).toEqual(["numero"]);
    const cart = details(pin());
    expect(addressMissing(cart)).toEqual([]);
    expect(addressMissing(applyCartPatch(cart, { address: { numero: "9" } }))).toEqual([]);
  });
  test("a saved address needs the confirmation, also with another number, until the customer agrees", () => {
    const saved = applyCartPatch(delivery, { location: PIN, address: { numero: "342" } });
    expect(addressMissing(saved)).toEqual(["address_confirmation"]);
    expect(addressMissing(applyCartPatch(saved, { address: { numero: "9" } }))).toEqual(["address_confirmation"]);
    const agreed = { ...saved, addressConfirmed: addressKey(saved.address, PIN) };
    expect(addressMissing(agreed)).toEqual([]);
    expect(addressMissing(applyCartPatch(agreed, { address: { numero: "9" } }))).toEqual([]);
    expect(addressMissing(pin(saved))).toEqual(["numero"]);
    expect(addressMissing(details(pin(saved)))).toEqual([]);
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
  const { fields } = ADDRESS_DETAILS_FORM.definition;
  test("asks only for the number and the complement, and both are optional", () => {
    expect(fields.map((f) => [f.name, f.required])).toEqual([
      ["mt_numero", false],
      ["mt_complemento", false],
    ]);
    for (const f of fields) {
      expect(f.label.length).toBeLessThanOrEqual(20);
      expect(f.helper?.length).toBeLessThanOrEqual(80);
    }
  });
  test("a blank number means no number, so the assistant does not ask again", () => {
    const m = inbound(formReply({ mt_numero: "", mt_complemento: "" }));
    expect(m.addressForm).toBeUndefined();
    expect(m).toMatchObject({
      contentType: "form",
      replyId: "mt:address_details",
      addressDetails: { numero: "S/N", complemento: null },
    });
    const cart = applyAddressAnswer(pin(), { kind: "details", ...m.addressDetails! }, "location");
    expect(addressMissing(cart)).toEqual([]);
  });
  test("one answer is enough, and another form is not this one", () => {
    expect(addressDetailsOf(formReply({ mt_complemento: "casa 2" }))).toEqual({ numero: "S/N", complemento: "casa 2" });
    expect(addressDetailsOf(formReply({ mt_numero: "342" }))).toEqual({ numero: "342", complemento: null });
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
  test("a pending fee reads A confirmar, and the total does not promise the fee", () => {
    const input = {
      total: { items: [], subtotalCents: 2000, deliveryFeeCents: 0, totalCents: 2000 },
      fulfillment: "delivery" as const,
      address: cart.address,
      location: cart.location,
      payment: null,
    };
    expect(renderOrderSummary({ ...input, feePending: true })).toContain(
      `Taxa de entrega — A confirmar\n*Total: ${formatBRL(2000)} + taxa de entrega*`,
    );
    expect(renderOrderSummary(input)).not.toContain("confirmar\n");
    expect(renderOrderSummary({ ...input, fulfillment: "pickup", feePending: true })).not.toContain("A confirmar");
  });
  test("only a pin in the method `location` has a pending fee", () => {
    expect([isFeePending("location", PIN), isFeePending("location", null), isFeePending("form", PIN)]).toEqual([
      true,
      false,
      false,
    ]);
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
      paymentMethod: "dinheiro",
      changeForCents: 5000,
      subtotalCents: 0,
      deliveryFeeCents: 0,
      deliveryFeePending: true,
      totalCents: 0,
    });
    expect(lines.map((l) => l.text)).toContain("Localização no mapa, 342 - apto 12");
    expect(lines.map((l) => l.text).find((t) => t.startsWith("Taxa de entrega"))).toEndWith(" A confirmar");
    expect(lines.map((l) => l.text)).toContain("Troco para R$ 50,00");
    const qr = lines.find((l) => l.qr !== undefined);
    expect(qr?.qr).toBe(mapsUrl(PIN));
    const bytes = [...encodeEscPos([qr!])];
    const data = [...new TextEncoder().encode(mapsUrl(PIN))];
    const at = bytes.findIndex((_, i) => bytes.slice(i, i + 3).join() === "29,40,107" && bytes[i + 6] === 0x50);
    expect(bytes[at + 3]! + bytes[at + 4]! * 256).toBe(data.length + 3);
    expect(bytes.slice(at + 8, at + 8 + data.length)).toEqual(data);
  });
});
