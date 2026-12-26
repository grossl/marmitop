// WhatsApp buttons of the chat order (ADR-048, FR-265..FR-273). Pure. The server builds every id,
// title, and link; the model only picks a set. An id from a webhook is data: compare it with the
// cart, never load a cart by it.

import { PAYMENT_LABELS } from "../payment-labels";

export interface MessageButton {
  readonly id: string;
  readonly title: string;
}

/** `messages.interactive`. The body stays in `messages.body`. */
export type MessageButtons =
  | { readonly kind: "buttons"; readonly buttons: readonly MessageButton[] }
  | { readonly kind: "list"; readonly button: string; readonly rows: readonly MessageButton[] }
  | { readonly kind: "link"; readonly link: { readonly title: string; readonly url: string } }
  /** FR-277. The send job finds the form at backend-uatis; `button` opens it. */
  | { readonly kind: "form"; readonly form: AddressFormKind; readonly button: string };

/** The full address, or what a map pin does not tell (FR-287). */
export type AddressFormKind = "address" | "address_details";

export type ButtonSet = "fulfillment" | AddressFormKind | "payment" | "change";

/** WhatsApp's body limit for a message with reply buttons. */
export const BUTTONS_BODY_MAX = 1024;

export const CONFIRM_ID_PREFIX = "mt:confirm:";
const CONFIRM_ID = /^mt:confirm:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d{0,8})$/;

export interface ConfirmTap {
  readonly cartId: string;
  readonly version: number;
}

export function confirmButtonId(cartId: string, version: number): string {
  return `${CONFIRM_ID_PREFIX}${cartId}:${version}`;
}

export function parseConfirmId(replyId: string | null): ConfirmTap | null {
  const match = replyId === null ? null : CONFIRM_ID.exec(replyId);
  if (!match?.[1] || !match[2]) return null;
  return { cartId: match[1], version: Number(match[2]) };
}

const SETS: Readonly<Record<ButtonSet, MessageButtons>> = {
  fulfillment: {
    kind: "buttons",
    buttons: [
      { id: "mt:pickup", title: "Retirada" },
      { id: "mt:delivery", title: "Entrega" },
    ],
  },
  address: { kind: "form", form: "address", button: "Informar endereço" },
  address_details: { kind: "form", form: "address_details", button: "Informar número" },
  payment: {
    kind: "list",
    button: "Escolher",
    rows: Object.entries(PAYMENT_LABELS).map(([method, title]) => ({ id: `mt:pay:${method}`, title })),
  },
  change: { kind: "buttons", buttons: [{ id: "mt:no_change", title: "Sem troco" }] },
};

export function buttonSet(set: ButtonSet): MessageButtons {
  return SETS[set];
}

export function menuLinkButton(url: string): MessageButtons {
  return { kind: "link", link: { title: "Ver cardápio", url } };
}

/** FR-268. Null when the summary is too long for buttons: it then goes out as text. */
export function summaryButtons(cartId: string, version: number, body: string): MessageButtons | null {
  if (body.length > BUTTONS_BODY_MAX) return null;
  return {
    kind: "buttons",
    buttons: [
      { id: confirmButtonId(cartId, version), title: "Confirmar" },
      { id: "mt:edit", title: "Alterar" },
      { id: "mt:attendant", title: "Atendente" },
    ],
  };
}

/** The labels the inbox shows (FR-272). Reads stored JSON, so it accepts anything. */
export function buttonTitles(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  const v = value as { kind?: unknown; button?: unknown; buttons?: unknown; rows?: unknown; link?: unknown };
  if (v.kind === "form") return typeof v.button === "string" ? [v.button] : [];
  const list = v.kind === "buttons" ? v.buttons : v.kind === "list" ? v.rows : v.kind === "link" ? [v.link] : [];
  if (!Array.isArray(list)) return [];
  return list.flatMap((b: unknown) => {
    const title = (b as { title?: unknown } | null | undefined)?.title;
    return typeof title === "string" ? [title] : [];
  });
}
