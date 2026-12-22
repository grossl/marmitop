// The address form of the chat order (ADR-049, FR-276..FR-279). Pure. A WhatsApp Flow that Uatis
// creates and sends. The answers come from a webhook: they are data, trimmed and cut here.

import { neighborhoodKey } from "../delivery-fee";
import type { CartAddress } from "./cart";

export interface GatewayFormField {
  readonly name: string;
  readonly label: string;
  readonly type: "short_text" | "single_choice";
  readonly required: boolean;
  readonly helper?: string;
  readonly options?: readonly { readonly id: string; readonly title: string }[];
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
const DISTRICT_LIST = "mt_bairro_lista";
const EXTRA = "mt_complemento";

/** The form with a typed neighborhood. The send job finds a form by its name. Change the name when the fields change. */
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

/** WhatsApp shows at most 20 options, and "Outro bairro" is one of them. */
export const MAX_FORM_NEIGHBORHOODS = 19;
export const MAX_FORM_NEIGHBORHOOD_CHARS = 30;
/** A neighborhood key has no underscore, so this id is never a neighborhood. */
const OTHER_ID = "_outro";

/** FNV-1a, 32 bits: a short name for one list of options, not a secret. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (const char of text) h = Math.imul(h ^ (char.codePointAt(0) ?? 0), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * FR-283: the form for these neighborhoods. No neighborhoods, too many, or a long name gives
 * `ADDRESS_FORM`. A published form cannot change, so the name holds a hash of the options. The order
 * of the list and the fees do not change it.
 */
export function addressFormFor(neighborhoods: readonly string[]): GatewayForm {
  const fits =
    neighborhoods.length > 0 &&
    neighborhoods.length <= MAX_FORM_NEIGHBORHOODS &&
    neighborhoods.every((n) => n.length <= MAX_FORM_NEIGHBORHOOD_CHARS && neighborhoodKey(n) !== "");
  if (!fits) return ADDRESS_FORM;
  const options = neighborhoods
    .map((title) => ({ id: neighborhoodKey(title), title }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    name: `${ADDRESS_FORM.name} (${hash(JSON.stringify(options))})`,
    definition: {
      ...ADDRESS_FORM.definition,
      fields: ADDRESS_FORM.definition.fields.flatMap((field): GatewayFormField[] =>
        field.name !== DISTRICT
          ? [field]
          : [
              {
                name: DISTRICT_LIST,
                label: "Bairro",
                type: "single_choice",
                required: true,
                options: [...options, { id: OTHER_ID, title: "Outro bairro" }],
              },
              {
                name: DISTRICT,
                label: "Outro bairro",
                type: "short_text",
                required: false,
                helper: "Só se o seu bairro não está na lista",
              },
            ],
      ),
    },
  };
}

/** A picked option as text: "vila-nova" → "Vila Nova". The ingest puts the saved name back when it knows it. */
function pickedNeighborhood(id: string | null): string | null {
  if (id === null || id === OTHER_ID) return null;
  return id.replace(/-/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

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
    bairro: pickedNeighborhood(answer(raw, DISTRICT_LIST, 80)) ?? answer(raw, DISTRICT, 80),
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
