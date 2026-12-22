// The sample ticket for the "test" button and `bun run test-print`.

import { encodeEscPos, renderOrderTicket } from "@mt/core";

export function testTicket(restaurantName: string, columns: number): Uint8Array {
  return encodeEscPos(
    renderOrderTicket(
      {
        restaurantName,
        timezone: "America/Sao_Paulo",
        code: "TESTE",
        fulfillment: "delivery",
        source: "counter",
        createdAt: new Date(),
        customerName: "Cliente de teste",
        customerPhone: "5511999990000",
        items: [
          { name: "Marmita média — frango grelhado", sizeName: "M", unitPriceCents: 2200, qty: 1, notes: "sem cebola" },
          { name: "Refrigerante lata", sizeName: null, unitPriceCents: 600, qty: 2, notes: null },
        ],
        notes: "Teste de impressão: ç ã é ô Ç Õ",
        logradouro: "Rua das Flores",
        numero: "342",
        complemento: null,
        bairro: "Vila Madalena",
        cidade: "São Paulo",
        uf: "SP",
        cep: "05435000",
        paymentMethod: "dinheiro",
        changeForCents: 5000,
        subtotalCents: 3400,
        deliveryFeeCents: 500,
        totalCents: 3900,
      },
      columns,
    ),
  );
}
