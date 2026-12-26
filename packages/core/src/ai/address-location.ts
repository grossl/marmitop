// The delivery address by location (ADR-052, FR-286..FR-288). Pure. A customer sends an address in
// three ways: the full form, a map pin, or the short form that completes a pin.

import { type DeliveryAddressMethod, type GeoPoint, mapsUrl, toGeoPoint } from "../location";
import type { MessageButtons } from "./buttons";
import { addressKey, applyAddressForm, applyCartPatch, type CartAddress, type CartState } from "./cart";
import { formatAddressLine } from "./summary";

export interface AddressDetails {
  readonly numero: string | null;
  readonly complemento: string | null;
}

/** `messages.form_answers`. A full address has no `kind`, as migration 0039 stored it. */
export type AddressAnswer =
  | (CartAddress & { readonly kind?: undefined })
  | ({ readonly kind: "location" } & GeoPoint)
  | ({ readonly kind: "details" } & AddressDetails);

const NO_ADDRESS: CartAddress = { logradouro: null, numero: null, bairro: null, complemento: null };

/** Returns the same cart when the answer does not apply to it. */
export function applyAddressAnswer(cart: CartState, answer: AddressAnswer, method: DeliveryAddressMethod): CartState {
  if (answer.kind === undefined) return applyAddressForm(cart, answer);
  // FR-286: a pin or its details never turn Retirada into Entrega.
  if (cart.fulfillment === "pickup") return cart;
  if (answer.kind === "location") {
    const location = toGeoPoint(answer.latitude, answer.longitude);
    if (method !== "location" || location === null) return cart;
    const next = applyCartPatch(
      { ...cart, address: NO_ADDRESS, location: null },
      { fulfillment: "delivery", location },
    );
    // FR-288: the customer just sent this place, so nobody asks about it.
    return { ...next, addressConfirmed: addressKey(next.address, location) };
  }
  if (cart.location === null && cart.address.logradouro === null) return cart;
  return applyCartPatch(cart, {
    address: {
      numero: answer.numero,
      // Blank text clears a field, and null keeps it (FR-276). The form always asks for the complement.
      complemento: answer.complemento ?? "",
    },
  });
}

const OK_PREFIX = "mt:addr:ok:";
const CHANGE_ID = "mt:addr:no";
/** Every address answer button starts with this. */
export const ADDRESS_TAP_PREFIX = "mt:addr:";

/** The answer to the address question. `ok` counts only when `key` is the key of the current address. */
export type AddressTap = { readonly kind: "ok"; readonly key: string } | { readonly kind: "change" };

export function parseAddressTap(replyId: string | null): AddressTap | null {
  if (replyId === CHANGE_ID) return { kind: "change" };
  return replyId?.startsWith(OK_PREFIX) ? { kind: "ok", key: replyId.slice(OK_PREFIX.length) } : null;
}

export interface AddressQuestion {
  readonly key: string;
  readonly body: string;
  readonly interactive: MessageButtons;
}

/** FR-288. The server writes it, as it writes the summary. `saved`: the address equals the customer record. */
export function addressQuestion(cart: CartState, saved: boolean): AddressQuestion {
  const { address, location } = cart;
  const key = addressKey(address, location);
  const lines =
    address.logradouro === null && location !== null
      ? [
          "Entregar nesta localização?",
          "",
          `📍 ${mapsUrl(location)}`,
          `Número: ${address.numero ?? "-"}`,
          address.complemento === null ? null : `Complemento: ${address.complemento}`,
          address.bairro === null ? null : `Bairro: ${address.bairro}`,
        ]
      : [
          "Entregar neste endereço?",
          "",
          formatAddressLine(address),
          location === null ? null : `📍 ${mapsUrl(location)}`,
        ];
  return {
    key,
    body: lines.filter((l): l is string => l !== null).join("\n"),
    interactive: {
      kind: "buttons",
      buttons: [
        { id: `${OK_PREFIX}${key}`, title: saved ? "Sim, entregar aqui" : "Sim, está certo" },
        { id: CHANGE_ID, title: saved ? "Outro endereço" : "Corrigir" },
      ],
    },
  };
}
