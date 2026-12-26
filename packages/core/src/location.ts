// A map pin (ADR-052). Pure. Browser code imports it from `@mt/core/location`.

export interface GeoPoint {
  readonly latitude: number;
  readonly longitude: number;
}

/** How the WhatsApp order takes the delivery address (FR-285). */
export type DeliveryAddressMethod = "form" | "location";

/** The label of an address that is a pin with no street. */
export const PIN_LABEL = "Localização no mapa";

const inRange = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;

/** Null unless both parts are valid coordinates. Webhook data and database rows pass here. */
export function toGeoPoint(latitude: unknown, longitude: unknown): GeoPoint | null {
  return inRange(latitude, 90) && inRange(longitude, 180) ? { latitude, longitude } : null;
}

export function mapsUrl(point: GeoPoint): string {
  return `https://www.google.com/maps?q=${String(point.latitude)},${String(point.longitude)}`;
}
