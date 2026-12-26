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
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (const char of text) h = Math.imul(h ^ (char.codePointAt(0) ?? 0), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

interface FormOption {
  readonly id: string;
  readonly title: string;
}

/** Null when the form cannot list these neighborhoods: none, too many, or a long name. */
function neighborhoodOptions(neighborhoods: readonly string[]): FormOption[] | null {
  const fits =
    neighborhoods.length > 0 &&
    neighborhoods.length <= MAX_FORM_NEIGHBORHOODS &&
    neighborhoods.every((n) => n.length <= MAX_FORM_NEIGHBORHOOD_CHARS && neighborhoodKey(n) !== "");
  if (!fits) return null;
  return neighborhoods.map((title) => ({ id: neighborhoodKey(title), title })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

function listFields(options: readonly FormOption[]): GatewayFormField[] {
  return [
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
  ];
}

/** A published form cannot change, so the name holds a hash of the options (FR-283). */
const listName = (name: string, options: readonly FormOption[]) => `${name} (${shortHash(JSON.stringify(options))})`;

/** FR-283: the form for these neighborhoods. The order of the list and the fees do not change it. */
export function addressFormFor(neighborhoods: readonly string[]): GatewayForm {
  const options = neighborhoodOptions(neighborhoods);
  if (options === null) return ADDRESS_FORM;
  return {
    name: listName(ADDRESS_FORM.name, options),
    definition: {
      ...ADDRESS_FORM.definition,
      fields: ADDRESS_FORM.definition.fields.flatMap((f) => (f.name === DISTRICT ? listFields(options) : [f])),
    },
  };
}

/** FR-287: what a map pin does not tell. It asks for the neighborhood only when the fee depends on it. */
export function addressDetailsFormFor(neighborhoods: readonly string[]): GatewayForm {
  const base = "Marmitop: número e complemento";
  const field = (name: string) => ADDRESS_FORM.definition.fields.filter((f) => f.name === name);
  const options = neighborhoodOptions(neighborhoods);
  const district = neighborhoods.length === 0 ? [] : options === null ? field(DISTRICT) : listFields(options);
  return {
    name: neighborhoods.length === 0 ? base : options === null ? `${base} (bairro)` : listName(base, options),
    definition: {
      title: "Número e complemento",
      submit: "Enviar",
      fields: [...field(NUMBER), ...field(EXTRA), ...district],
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
/** `messages.reply_id` of the short form after a pin (FR-287). */
export const ADDRESS_DETAILS_REPLY_ID = "mt:address_details";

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

/** The answers of an inbound `nfm_reply`. */
function formAnswersOf(content: unknown): Record<string, unknown> | null {
  if (!isRecord(content) || content.kind !== "interactive" || !isRecord(content.data)) return null;
  if (content.data.type !== "nfm_reply" || !isRecord(content.data.nfm_reply)) return null;
  const json = content.data.nfm_reply.response_json;
  let raw: unknown;
  try {
    raw = typeof json === "string" ? JSON.parse(json) : json;
  } catch {
    return null;
  }
  return isRecord(raw) ? raw : null;
}

const districtOf = (raw: Record<string, unknown>) =>
  pickedNeighborhood(answer(raw, DISTRICT_LIST, 80)) ?? answer(raw, DISTRICT, 80);

/** The address of an address form reply. Null for another form, or for anything that is not a form. */
export function addressFormOf(content: unknown): CartAddress | null {
  const raw = formAnswersOf(content);
  if (raw === null || !(STREET in raw)) return null;
  const address: CartAddress = {
    logradouro: answer(raw, STREET, 120),
    numero: normalizeHouseNumber(answer(raw, NUMBER, 20)),
    bairro: districtOf(raw),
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

/** The answers of the short form (FR-287). Null for any other content. */
export function addressDetailsOf(content: unknown): Omit<CartAddress, "logradouro"> | null {
  const raw = formAnswersOf(content);
  if (raw === null || STREET in raw || !(NUMBER in raw)) return null;
  return {
    numero: normalizeHouseNumber(answer(raw, NUMBER, 20)),
    complemento: answer(raw, EXTRA, 80),
    bairro: districtOf(raw),
  };
}

export function addressDetailsBody(details: Omit<CartAddress, "logradouro">): string {
  return [
    "Número e complemento (formulário)",
    `Número: ${details.numero ?? "-"}`,
    details.complemento === null ? null : `Complemento: ${details.complemento}`,
    details.bairro === null ? null : `Bairro: ${details.bairro}`,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}
