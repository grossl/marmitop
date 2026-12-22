// The delivery fee of an address (ADR-050, FR-281). Pure. The one rule for the assistant, the online
// menu, manual orders, and the public API. Browser code imports it from `@mt/core/delivery-fee`.

export interface NeighborhoodFee {
  readonly neighborhood: string;
  readonly feeCents: number;
}

export interface DeliveryFees {
  /** For a neighborhood that is not in the list, and for every delivery when the list is empty. */
  readonly deliveryFeeCents: number;
  readonly deliveryFees: readonly NeighborhoodFee[];
}

/** "Vila Nova", "vila nova", and "VILA-NOVA" have the key `vila-nova`. */
export function neighborhoodKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function findNeighborhood(
  fees: readonly NeighborhoodFee[],
  name: string | null | undefined,
): NeighborhoodFee | null {
  const key = neighborhoodKey(name ?? "");
  return key === "" ? null : (fees.find((f) => neighborhoodKey(f.neighborhood) === key) ?? null);
}

/** Null while the fee depends on a neighborhood that nobody gave yet. */
export function deliveryFeeFor(fees: DeliveryFees, neighborhood: string | null | undefined): number | null {
  if (fees.deliveryFees.length > 0 && !neighborhood?.trim()) return null;
  return findNeighborhood(fees.deliveryFees, neighborhood)?.feeCents ?? fees.deliveryFeeCents;
}

/** `restaurant_settings.delivery_fees`. A malformed row is dropped. */
export function toNeighborhoodFees(raw: unknown): NeighborhoodFee[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r): NeighborhoodFee[] => {
    const row = r as { neighborhood?: unknown; fee_cents?: unknown } | null;
    const feeCents = Number(row?.fee_cents ?? Number.NaN);
    if (typeof row?.neighborhood !== "string" || !Number.isSafeInteger(feeCents) || feeCents < 0) return [];
    return [{ neighborhood: row.neighborhood, feeCents }];
  });
}
