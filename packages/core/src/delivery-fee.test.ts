// covers FR-281, FR-282
import { describe, expect, test } from "bun:test";

import { deliveryFeeFor, findNeighborhood, neighborhoodKey, toNeighborhoodFees } from "./delivery-fee";

const fees = {
  deliveryFeeCents: 700,
  deliveryFees: [
    { neighborhood: "Centro", feeCents: 500 },
    { neighborhood: "Jardim América", feeCents: 0 },
  ],
};

describe("delivery fee by neighborhood", () => {
  test.each([
    ["Centro", 500],
    [" CENTRO ", 500],
    ["jardim america", 0],
    ["Jardim-América", 0],
    ["Vila Nova", 700],
    ["Centro Histórico", 700],
    ["???", 700],
  ])("%p costs %p", (name, cents) => expect(deliveryFeeFor(fees, name)).toBe(cents));

  test.each([null, undefined, "", "  "])("%p is not known yet", (name) => {
    expect(deliveryFeeFor(fees, name)).toBeNull();
  });

  test("an empty list gives the fixed fee, also with no neighborhood", () => {
    expect(deliveryFeeFor({ deliveryFeeCents: 700, deliveryFees: [] }, null)).toBe(700);
  });

  test("keys have no case, accents, or punctuation", () => {
    expect(neighborhoodKey("  São João d'El-Rei  ")).toBe("sao-joao-d-el-rei");
    expect(findNeighborhood(fees.deliveryFees, "vila")).toBeNull();
  });

  test("malformed stored rows are dropped", () => {
    expect(
      toNeighborhoodFees([
        { neighborhood: "A", fee_cents: 100 },
        { neighborhood: "B", fee_cents: "200" },
        { neighborhood: "C" },
        { neighborhood: "D", fee_cents: -1 },
        { neighborhood: 5, fee_cents: 1 },
        null,
      ]),
    ).toEqual([
      { neighborhood: "A", feeCents: 100 },
      { neighborhood: "B", feeCents: 200 },
    ]);
    expect(toNeighborhoodFees(undefined)).toEqual([]);
  });
});
