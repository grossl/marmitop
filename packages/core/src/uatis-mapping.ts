// backend-uatis payload mapping (ADR-002 Amendment 1, 06.api-spec.md). Pure.
// Webhook events and `GET /v1/messages` items share one message shape, so both map here.

import {
  ADDRESS_DETAILS_REPLY_ID,
  ADDRESS_FORM_REPLY_ID,
  addressDetailsBody,
  addressDetailsOf,
  addressFormBody,
  addressFormOf,
} from "./ai/address-form";
import type { AddressDetails } from "./ai/address-location";
import type { MessageButtons } from "./ai/buttons";
import type { CartAddress } from "./ai/cart";
import { normalizePhoneE164 } from "./br-documents";
import { AppError } from "./errors";
import { type GeoPoint, mapsUrl, toGeoPoint } from "./location";

export type MessageStatus = "pending" | "sent" | "delivered" | "read" | "failed";
export type MessageDirection = "in" | "out";

/** Inbound content that is not text is stored with this body (ADR-002 Amendment 1). */
export const UNSUPPORTED_MEDIA_BODY = "[mídia não suportada]";

/** The internal shape of a backend-uatis message. */
export interface GatewayMessage {
  readonly externalId: string;
  readonly conversationExternalId: string | null;
  readonly direction: MessageDirection;
  readonly body: string;
  readonly contentType: "text" | "location" | "reply" | "form" | "unsupported";
  /** The id of the button or list row the customer tapped (FR-264). Data, not proof. Null otherwise. */
  readonly replyId: string | null;
  /** The answers of the address form (FR-278). Absent or null otherwise. */
  readonly addressForm?: CartAddress | null;
  /** The answers of the short form after a pin (FR-287). Absent or null otherwise. */
  readonly addressDetails?: AddressDetails | null;
  /** The coordinates of a shared location (FR-286). Absent or null otherwise. */
  readonly location?: GeoPoint | null;
  /** Null when backend-uatis sent a state Marmitop does not know. Callers leave the stored status alone. */
  readonly status: MessageStatus | null;
  /** E.164 when it can be normalized; the raw value otherwise; null when absent. */
  readonly contactAddress: string | null;
  readonly createdAt: Date;
  /**
   * Set when `status` is `failed` (FR-177): `error_code` and `error_message` for the row.
   * Absent or null otherwise.
   */
  readonly failure?: MessageFailure | null;
}

export interface MessageFailure {
  /** `whatsapp_<Meta code>` from `status.errors[0].code`, or `whatsapp_failed`. */
  readonly code: string;
  /** `errors[0].title` or `.message`, at most 200 characters. */
  readonly message: string | null;
}

/**
 * `organization_id` is the backend-uatis organization that sent the event; the receiver compares
 * it with the one stored at registration (FR-175, ADR-021). Null when the body has none.
 */
export type UatisWebhookEvent =
  | {
      readonly type: "message.created" | "message.updated";
      readonly deliveryId: string | null;
      readonly occurredAt: Date | null;
      readonly organizationId: string | null;
      readonly message: GatewayMessage;
    }
  | { readonly type: "conversation.updated"; readonly organizationId: string | null }
  | { readonly type: "ignored"; readonly eventType: string; readonly organizationId: string | null };

function invalid(path: string, message: string): AppError {
  return new AppError("validation_failed", "The webhook payload is invalid.", {
    details: [{ path, code: "invalid", message }],
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function date(v: unknown, path: string): Date {
  const text = str(v);
  const d = text ? new Date(text) : null;
  if (!d || Number.isNaN(d.getTime())) throw invalid(path, "Expected an ISO timestamp.");
  return d;
}

const STATES: Readonly<Record<string, MessageStatus>> = {
  pending: "pending",
  sent: "sent",
  delivered: "delivered",
  read: "read",
  failed: "failed",
  // backend-uatis reports inbound messages as `received`; Marmitop stores `delivered`.
  received: "delivered",
};

function mapStatus(status: unknown): MessageStatus | null {
  if (!isRecord(status)) return null;
  const state = status.state;
  return typeof state === "string" ? (STATES[state] ?? null) : null;
}

/** `messages.error_message` holds at most 200 characters (05.data-model.md). */
const ERROR_MESSAGE_MAX = 200;

/** FR-177: the first entry of `status.errors` when the state maps to `failed`. */
function mapFailure(status: unknown): MessageFailure | null {
  if (mapStatus(status) !== "failed" || !isRecord(status)) return null;
  const first = Array.isArray(status.errors) ? status.errors[0] : undefined;
  const error = isRecord(first) ? first : {};
  const code =
    typeof error.code === "number" && Number.isInteger(error.code) ? `whatsapp_${error.code}` : "whatsapp_failed";
  const text = str(error.title) ?? str(error.message);
  return { code, message: text === null ? null : text.slice(0, ERROR_MESSAGE_MAX) };
}

/** `messages.body` holds 1-4096 characters (05.data-model.md). */
export const MESSAGE_BODY_MAX = 4096;

/**
 * The text of a `type: "text"` content envelope. backend-uatis stores `text` as a plain
 * string (its `outgoingContent` and the Meta ingest); its 06.api-spec.md documents
 * `text: { body }`. Both are read (ADR-002 Amendment 2). Empty text counts as no text.
 */
function textOf(content: unknown): string | null {
  if (!isRecord(content) || content.type !== "text") return null;
  const text = content.text;
  const body = typeof text === "string" ? text : isRecord(text) && typeof text.body === "string" ? text.body : null;
  if (body === null || body.trim() === "") return null;
  return body.length > MESSAGE_BODY_MAX ? body.slice(0, MESSAGE_BODY_MAX) : body;
}

/**
 * The text of a `type: "data"`, `kind: "location"` envelope (ADR-002 Amendment 4): the place
 * name and address that are present, then a Google Maps link. Null without valid coordinates.
 */
function locationOf(content: unknown): { readonly body: string; readonly point: GeoPoint } | null {
  if (!isRecord(content) || content.type !== "data" || content.kind !== "location" || !isRecord(content.data)) {
    return null;
  }
  const data = content.data;
  const point = toGeoPoint(data.latitude, data.longitude);
  if (point === null) return null;
  const parts = [str(data.name), str(data.address)].filter((p): p is string => p !== null && p.trim() !== "");
  const label = parts.length > 0 ? parts.join(" - ") : "Localização";
  const body = `📍 ${label}\n${mapsUrl(point)}`;
  return { body: body.length > MESSAGE_BODY_MAX ? body.slice(0, MESSAGE_BODY_MAX) : body, point };
}

/** `messages.reply_id` holds 1-256 characters (05.data-model.md). */
export const REPLY_ID_MAX = 256;

/**
 * A tap (FR-264): `interactive` with `button_reply` or `list_reply`, or a template quick reply
 * (`button`, text only). A form reply (`nfm_reply`) or a reply with no title gives null.
 */
function replyOf(content: unknown): { readonly title: string; readonly id: string | null } | null {
  if (!isRecord(content) || content.type !== "data" || !isRecord(content.data)) return null;
  const data = content.data;
  if (content.kind === "button") {
    const title = str(data.text)?.trim();
    return title ? { title: title.slice(0, MESSAGE_BODY_MAX), id: null } : null;
  }
  if (content.kind !== "interactive") return null;
  const reply =
    data.type === "button_reply" ? data.button_reply : data.type === "list_reply" ? data.list_reply : undefined;
  if (!isRecord(reply)) return null;
  const title = str(reply.title)?.trim();
  if (!title) return null;
  const id = str(reply.id);
  return { title: title.slice(0, MESSAGE_BODY_MAX), id: id !== null && id.length <= REPLY_ID_MAX ? id : null };
}

/** Map one backend-uatis message (webhook `data.message` or a poll item). */
export function mapUatisMessage(raw: unknown): GatewayMessage {
  if (!isRecord(raw)) throw invalid("message", "Expected an object.");
  const externalId = str(raw.id);
  if (!externalId) throw invalid("message.id", "Missing message id.");
  const direction = raw.direction;
  if (direction !== "in" && direction !== "out") throw invalid("message.direction", 'Expected "in" or "out".');
  const textBody = textOf(raw.content);
  const location = textBody === null ? locationOf(raw.content) : null;
  const reply = textBody === null && location === null ? replyOf(raw.content) : null;
  const other = textBody === null && location === null && reply === null;
  const form = other ? addressFormOf(raw.content) : null;
  const details = other && form === null ? addressDetailsOf(raw.content) : null;
  const formBody = form !== null ? addressFormBody(form) : details !== null ? addressDetailsBody(details) : null;
  const address = str(raw.contact_address);
  return {
    externalId,
    conversationExternalId: str(raw.conversation_id),
    direction,
    body: textBody ?? location?.body ?? reply?.title ?? formBody ?? UNSUPPORTED_MEDIA_BODY,
    contentType:
      textBody !== null
        ? "text"
        : location !== null
          ? "location"
          : reply !== null
            ? "reply"
            : formBody !== null
              ? "form"
              : "unsupported",
    replyId: form !== null ? ADDRESS_FORM_REPLY_ID : details !== null ? ADDRESS_DETAILS_REPLY_ID : (reply?.id ?? null),
    ...(form === null ? {} : { addressForm: form }),
    ...(details === null ? {} : { addressDetails: details }),
    ...(location === null ? {} : { location: location.point }),
    status: mapStatus(raw.status),
    contactAddress: address ? (normalizePhoneE164(address) ?? address) : null,
    createdAt: date(raw.created_at, "message.created_at"),
    failure: mapFailure(raw.status),
  };
}

/**
 * Like `mapUatisMessage`, but returns null for the `internal` direction: backend-uatis keeps
 * agent tool traffic there, and it never reaches a customer. Malformed rows still throw.
 */
export function tryMapUatisMessage(raw: unknown): GatewayMessage | null {
  if (isRecord(raw) && raw.direction === "internal") return null;
  return mapUatisMessage(raw);
}

/** Parse a verified `POST /v1/webhooks/uatis/{restaurant_id}` body. Call it after the signature check. */
export function parseUatisWebhookEvent(body: unknown): UatisWebhookEvent {
  if (!isRecord(body)) throw invalid("", "Expected a JSON object.");
  const type = str(body.type);
  if (!type) throw invalid("type", "Missing event type.");
  const organizationId = str(body.organization_id);
  if (type === "conversation.updated") return { type: "conversation.updated", organizationId };
  if (type !== "message.created" && type !== "message.updated")
    return { type: "ignored", eventType: type, organizationId };
  const data = body.data;
  if (!isRecord(data) || !isRecord(data.message)) throw invalid("data.message", "Missing message.");
  // Agent tool traffic never reaches a customer (ADR-002 Amendment 2).
  if (data.message.direction === "internal") return { type: "ignored", eventType: type, organizationId };
  const message = mapUatisMessage(data.message);
  const createdAt = str(body.created_at);
  const occurred = createdAt ? new Date(createdAt) : null;
  return {
    type,
    deliveryId: str(body.id),
    organizationId,
    occurredAt: occurred && !Number.isNaN(occurred.getTime()) ? occurred : null,
    message,
  };
}

const RANK: Readonly<Record<"pending" | "sent" | "delivered" | "read", number>> = {
  pending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

/**
 * Status only moves forward (FR-106): pending, sent, delivered, read. `failed` is reachable from
 * pending and sent, and nothing leaves it. An older event never moves a status back.
 */
export function nextMessageStatus(current: MessageStatus, incoming: MessageStatus | null): MessageStatus {
  if (incoming === null || current === "failed") return current;
  if (incoming === "failed") return current === "pending" || current === "sent" ? "failed" : current;
  return RANK[incoming] > RANK[current] ? incoming : current;
}

export function buildUatisSendTextBody(input: { to: string; fromAddress: string; body: string }) {
  return { to: input.to, from_address: input.fromAddress, text: { body: input.body } };
}

export function buildUatisSendTemplateBody(input: {
  to: string;
  fromAddress: string;
  templateName: string;
  language: string;
}) {
  return {
    to: input.to,
    from_address: input.fromAddress,
    template: { name: input.templateName, language: input.language, components: [] as unknown[] },
  };
}

/** `interactive` of `POST /v1/messages` (FR-265). A list goes out as one section with no title. */
export function buildUatisSendInteractiveBody(input: {
  to: string;
  fromAddress: string;
  body: string;
  buttons: MessageButtons;
  formId?: string;
}) {
  const { body, buttons } = input;
  const interactive =
    buttons.kind === "buttons"
      ? { kind: "buttons" as const, body, buttons: buttons.buttons }
      : buttons.kind === "list"
        ? { kind: "list" as const, body, button: buttons.button, sections: [{ rows: buttons.rows }] }
        : buttons.kind === "link"
          ? { kind: "link" as const, body, link: buttons.link }
          : { kind: "form" as const, form_id: input.formId, body, button: buttons.button };
  return { to: input.to, from_address: input.fromAddress, interactive };
}

/** The `201` body of `POST /v1/messages`. */
export function parseUatisSendResponse(raw: unknown): { externalId: string; status: MessageStatus } {
  if (!isRecord(raw) || !str(raw.id)) {
    throw new AppError("upstream_error", "backend-uatis returned an unexpected send response.");
  }
  return { externalId: raw.id as string, status: mapStatus(raw.status) ?? "pending" };
}
