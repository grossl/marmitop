// covers FR-265, FR-266, FR-267, FR-268, FR-270, FR-272, FR-273
import { describe, expect, test } from "bun:test";

import {
  BUTTONS_BODY_MAX,
  buttonSet,
  buttonTitles,
  confirmButtonId,
  menuLinkButton,
  parseConfirmId,
  summaryButtons,
} from "./buttons";

const CART = "3f6c1a0e-7a3b-4b1e-9c53-1f3f6d0f6a11";

describe("confirm id", () => {
  test("parses what it builds", () => {
    expect(confirmButtonId(CART, 7)).toBe(`mt:confirm:${CART}:7`);
    expect(parseConfirmId(confirmButtonId(CART, 7))).toEqual({ cartId: CART, version: 7 });
  });
  test.each([
    null,
    "",
    "mt:pickup",
    "mt:confirm:",
    `mt:confirm:${CART}`,
    `mt:confirm:${CART}:0`,
    `mt:confirm:${CART}:-1`,
    `mt:confirm:${CART}:1.5`,
    `mt:confirm:${CART}:7:8`,
    `mt:confirm:${CART}:7 `,
    "mt:confirm:not-a-uuid:7",
    `x${confirmButtonId(CART, 7)}`,
  ])("ignores %p", (id) => {
    expect(parseConfirmId(id)).toBeNull();
  });
});

describe("sets", () => {
  test("fulfillment", () => {
    expect(buttonSet("fulfillment")).toEqual({
      kind: "buttons",
      buttons: [
        { id: "mt:pickup", title: "Retirada" },
        { id: "mt:delivery", title: "Entrega" },
      ],
    });
  });
  test("payment is a list of the four methods", () => {
    expect(buttonSet("payment")).toEqual({
      kind: "list",
      button: "Escolher",
      rows: [
        { id: "mt:pay:pix", title: "Pix" },
        { id: "mt:pay:dinheiro", title: "Dinheiro" },
        { id: "mt:pay:cartao_credito", title: "Cartão de crédito" },
        { id: "mt:pay:cartao_debito", title: "Cartão de débito" },
      ],
    });
  });
  test("change", () => {
    expect(buttonSet("change")).toEqual({ kind: "buttons", buttons: [{ id: "mt:no_change", title: "Sem troco" }] });
  });
  test("menu link", () => {
    expect(menuLinkButton("https://x.test/m/abc")).toEqual({
      kind: "link",
      link: { title: "Ver cardápio", url: "https://x.test/m/abc" },
    });
  });
  test("titles fit the WhatsApp limits", () => {
    for (const b of [
      buttonSet("fulfillment"),
      buttonSet("payment"),
      buttonSet("change"),
      menuLinkButton("https://x.test"),
      summaryButtons(CART, 1, "x"),
    ])
      for (const title of buttonTitles(b)) expect(title.length).toBeLessThanOrEqual(20);
  });
});

describe("summaryButtons", () => {
  test("carries the cart id and version", () => {
    expect(summaryButtons(CART, 3, "Seu pedido:")).toEqual({
      kind: "buttons",
      buttons: [
        { id: `mt:confirm:${CART}:3`, title: "Confirmar" },
        { id: "mt:edit", title: "Alterar" },
        { id: "mt:attendant", title: "Atendente" },
      ],
    });
  });
  test("1,024 characters is the limit (FR-268)", () => {
    expect(BUTTONS_BODY_MAX).toBe(1024);
    expect(summaryButtons(CART, 3, "x".repeat(1024))).not.toBeNull();
    expect(summaryButtons(CART, 3, "x".repeat(1025))).toBeNull();
  });
});

describe("buttonTitles", () => {
  test("reads each kind, and gives nothing for other data", () => {
    expect(buttonTitles(buttonSet("fulfillment"))).toEqual(["Retirada", "Entrega"]);
    expect(buttonTitles(buttonSet("payment"))).toEqual(["Pix", "Dinheiro", "Cartão de crédito", "Cartão de débito"]);
    expect(buttonTitles(menuLinkButton("https://x.test"))).toEqual(["Ver cardápio"]);
    for (const bad of [null, "x", {}, { kind: "buttons" }, { kind: "form" }]) expect(buttonTitles(bad)).toEqual([]);
  });
});
