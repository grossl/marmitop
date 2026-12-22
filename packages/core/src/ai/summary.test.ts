// covers FR-273, FR-274, FR-186
import { describe, expect, test } from "bun:test";

import { formatBRL } from "../money";
import { renderOrderSummary } from "./summary";

const total = {
  items: [
    {
      menuItemId: "f",
      name: "Marmita de Frango",
      sizeName: "Grande",
      unitPriceCents: 2200,
      qty: 2,
      lineTotalCents: 4400,
      notes: "sem cebola",
      position: 0,
    },
    {
      menuItemId: "c",
      name: "Coca-Cola Lata",
      sizeName: null,
      unitPriceCents: 600,
      qty: 1,
      lineTotalCents: 600,
      notes: null,
      position: 1,
    },
  ],
  subtotalCents: 5000,
  deliveryFeeCents: 500,
  totalCents: 5500,
};

describe("renderOrderSummary", () => {
  test("delivery with complemento", () => {
    const text = renderOrderSummary({
      total,
      fulfillment: "delivery",
      address: { logradouro: "Rua das Flores", numero: "120", bairro: "Centro", complemento: "apto 3" },
      payment: null,
    });
    expect(text).toBe(
      [
        "Seu pedido:",
        `2x Marmita de Frango (Grande) — ${formatBRL(4400)}`,
        "   obs: sem cebola",
        `1x Coca-Cola Lata — ${formatBRL(600)}`,
        `Taxa de entrega — ${formatBRL(500)}`,
        `*Total: ${formatBRL(5500)}*`,
        "Entrega: Rua das Flores, 120, apto 3 — Centro",
        "",
        "Posso confirmar o pedido?",
      ].join("\n"),
    );
  });
  test("pickup has no fee line and says Retirada", () => {
    const text = renderOrderSummary({
      total: { ...total, deliveryFeeCents: 0, totalCents: 5000 },
      fulfillment: "pickup",
      address: { logradouro: null, numero: null, bairro: null, complemento: null },
      payment: null,
    });
    expect(text).not.toContain("Taxa de entrega");
    expect(text).toContain("Retirada no restaurante");
  });
  test("delivery without numero or complemento", () => {
    const text = renderOrderSummary({
      total,
      fulfillment: "delivery",
      address: { logradouro: "Rua A", numero: null, bairro: "Centro", complemento: null },
      payment: null,
    });
    expect(text).toContain("Entrega: Rua A — Centro");
  });
});

describe("payment line (FR-273, FR-274)", () => {
  const render = (payment: Parameters<typeof renderOrderSummary>[0]["payment"]) =>
    renderOrderSummary({
      total,
      fulfillment: "pickup",
      address: { logradouro: null, numero: null, bairro: null, complemento: null },
      payment,
    }).split("\n");

  test("comes after the address line and before the question", () => {
    const lines = render({ method: "pix", changeForCents: null });
    const at = lines.indexOf("Pagamento: Pix");
    expect(lines[at - 1]).toBe("Retirada no restaurante");
    expect(lines.slice(at + 1)).toEqual(["", "Posso confirmar o pedido?"]);
  });
  test("names each card type", () => {
    expect(render({ method: "cartao_credito", changeForCents: null })).toContain("Pagamento: Cartão de crédito");
    expect(render({ method: "cartao_debito", changeForCents: null })).toContain("Pagamento: Cartão de débito");
  });
  test("cash shows the change answer", () => {
    expect(render({ method: "dinheiro", changeForCents: 10_000 })).toContain(
      `Pagamento: Dinheiro (troco para ${formatBRL(10_000)})`,
    );
    expect(render({ method: "dinheiro", changeForCents: null })).toContain("Pagamento: Dinheiro (sem troco)");
  });
});
