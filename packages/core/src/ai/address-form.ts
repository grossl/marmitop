// The address form of the chat order (ADR-049, FR-276..FR-279). Pure. A WhatsApp Flow that Uatis
// creates and sends. The answers come from a webhook: they are data, trimmed and cut here.

import type { CartAddress } from "./cart";

export interface GatewayFormField {
  readonly name: string;
  readonly label: string;
  readonly type: "short_text";
  readonly required: boolean;
  readonly helper?: string;
}

/** `POST /v1/forms` of backend-uatis. Labels hold at most 20 characters, helpers 80. */
export interface GatewayForm {
  readonly name: string;
  readonly definition: {
    readonly title: string;
    readonly submit: string;
    readonly fields: readonly GatewayFormField[];
  };
}

const STREET = "mt_rua";
const NUMBER = "mt_numero";
const DISTRICT = "mt_bairro";
const EXTRA = "mt_complemento";

/** The send job finds the form by this name. Change the name when the fields change. */
export const ADDRESS_FORM: GatewayForm = {
  name: "Marmitop: endereço de entrega",
  definition: {
    title: "Endereço de entrega",
    submit: "Enviar endereço",
    fields: [
      { name: STREET, label: "Rua ou avenida", type: "short_text", required: true },
      {
        name: NUMBER,
        label: "Número",
        type: "short_text",
        required: true,
        helper: "Sem número? Escreva S/N",
      },
      { name: DISTRICT, label: "Bairro", type: "short_text", required: true },
      {
        name: EXTRA,
        label: "Complemento",
        type: "short_text",
        required: false,
        helper: "Apto, bloco ou ponto de referência",
      },
    ],
  },
};

/** `messages.reply_id` of a submitted address form. */
export const ADDRESS_FORM_REPLY_ID = "mt:address_form";

const NO_NUMBER = /^(s\s*[/.-]?\s*n[º°.]?|sem\s+n[uú]mero|sem)$/i;

/** "Sem número" and its short forms become `S/N` (FR-276). */
export function normalizeHouseNumber(value: string | null): string | null {
  const text = value?.trim() || null;
  return text !== null && NO_NUMBER.test(text) ? "S/N" : text;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function answer(raw: Record<string, unknown>, name: string, max: number): string | null {
  const value = raw[name];
  if (typeof value !== "string" && typeof value !== "number") return null;
  return String(value).replace(/\s+/g, " ").trim().slice(0, max).trim() || null;
}

/** The address of an inbound `nfm_reply`. Null for another form, or for anything that is not a form. */
export function addressFormOf(content: unknown): CartAddress | null {
  if (!isRecord(content) || content.kind !== "interactive" || !isRecord(content.data)) return null;
  if (content.data.type !== "nfm_reply" || !isRecord(content.data.nfm_reply)) return null;
  const json = content.data.nfm_reply.response_json;
  let raw: unknown;
  try {
    raw = typeof json === "string" ? JSON.parse(json) : json;
  } catch {
    return null;
  }
  if (!isRecord(raw) || !(STREET in raw)) return null;
  const address: CartAddress = {
    logradouro: answer(raw, STREET, 120),
    numero: normalizeHouseNumber(answer(raw, NUMBER, 20)),
    bairro: answer(raw, DISTRICT, 80),
    complemento: answer(raw, EXTRA, 80),
  };
  return Object.values(address).some((v) => v !== null) ? address : null;
}

/** The message text for the inbox and the model. */
export function addressFormBody(address: CartAddress): string {
  return [
    "Endereço de entrega (formulário)",
    `Rua ou avenida: ${address.logradouro ?? "-"}`,
    `Número: ${address.numero ?? "-"}`,
    `Bairro: ${address.bairro ?? "-"}`,
    address.complemento === null ? null : `Complemento: ${address.complemento}`,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}
