// One backend-uatis message, from a webhook or the reconciliation poll, becomes
// rows (FR-104..FR-107, 06.api-spec.md "POST /v1/webhooks/uatis"). Both paths
// call `applyGatewayMessage`, so a message that arrives twice creates one row.
//
//   in,  unknown external_id  → ingestInboundMessage + afterInboundMessage
//   in,  known external_id    → status moves forward only (FR-106)
//   out, known external_id    → status moves forward only (FR-106)
//   out, unknown external_id  → ignored in v1. Marmitop stores the id of its
//        own sends only after POST /v1/messages returns, so an echo can arrive
//        first; storing it would duplicate the message (06.api-spec.md).

import {
  type AddressAnswer,
  addressDetailsBody,
  addressFormBody,
  findNeighborhood,
  type GatewayMessage,
  type MessageFailure,
  type MessageStatus,
  nextMessageStatus,
} from "@mt/core";
import type { Tx } from "@mt/db";

import type { ServiceDeps } from "../../deps";
import { resendFormAsText } from "../ai/address-form";
import { ingestInboundMessage } from "../messaging/ingest-inbound";
import { loadOrderSettings } from "../orders/order-settings";
import { afterInboundMessage } from "./after-inbound";
import type { AutomaticResult } from "./automatic";

const E164 = /^\+[1-9][0-9]{7,14}$/;

export type ApplyResult =
  | {
      readonly action: "ingested";
      readonly messageId: string;
      readonly conversationId: string;
      readonly automatic: AutomaticResult | null;
    }
  | { readonly action: "status_updated"; readonly status: MessageStatus }
  | { readonly action: "unchanged" }
  | { readonly action: "ignored"; readonly reason: "no_phone" | "unknown_outbound" | "not_found" };

/**
 * FR-106: moves `messages.status` forward by `external_id`. Never backward. A move to `failed`
 * stores the WhatsApp error when the event carried one (FR-177).
 */
export async function applyStatusUpdate(
  tx: Tx,
  restaurantId: string,
  externalId: string,
  incoming: MessageStatus | null,
  failure: MessageFailure | null = null,
): Promise<ApplyResult> {
  const [row] = await tx<{ id: string; status: MessageStatus }[]>`
    select id, status from public.messages
    where restaurant_id = ${restaurantId} and external_id = ${externalId}
    for update
  `;
  if (row === undefined) return { action: "ignored", reason: "not_found" };
  const next = nextMessageStatus(row.status, incoming);
  if (next === row.status) return { action: "unchanged" };
  if (next === "failed") {
    await tx`
      update public.messages set status = 'failed',
        error_code = ${failure?.code ?? "whatsapp_failed"},
        error_message = ${failure?.message ?? null}
      where id = ${row.id} and restaurant_id = ${restaurantId} and status = ${row.status}
    `;
  } else {
    await tx`
      update public.messages set status = ${next}
      where id = ${row.id} and restaurant_id = ${restaurantId} and status = ${row.status}
    `;
  }
  return { action: "status_updated", status: next };
}

/** FR-283: a picked neighborhood takes the name that the restaurant saved, in the address and in the text. */
async function withSavedNeighborhood(tx: Tx, restaurantId: string, message: GatewayMessage): Promise<GatewayMessage> {
  const form = message.addressForm;
  const bairro = form?.bairro ?? message.addressDetails?.bairro;
  if (!bairro) return message;
  const { deliveryFees } = await loadOrderSettings(tx, restaurantId);
  const saved = findNeighborhood(deliveryFees, bairro);
  if (saved === null) return message;
  if (form) {
    const addressForm = { ...form, bairro: saved.neighborhood };
    return { ...message, addressForm, body: addressFormBody(addressForm) };
  }
  if (!message.addressDetails) return message;
  const addressDetails = { ...message.addressDetails, bairro: saved.neighborhood };
  return { ...message, addressDetails, body: addressDetailsBody(addressDetails) };
}

/** What the next assistant turn copies to the cart (FR-278, FR-286, FR-287). */
function addressAnswerOf(message: GatewayMessage): AddressAnswer | null {
  if (message.addressForm) return message.addressForm;
  if (message.addressDetails) return { kind: "details", ...message.addressDetails };
  return message.location ? { kind: "location", ...message.location } : null;
}

/** Runs in the caller's transaction, under the restaurant's `system` context. */
export async function applyGatewayMessage(
  tx: Tx,
  deps: ServiceDeps,
  restaurantId: string,
  message: GatewayMessage,
): Promise<ApplyResult> {
  const [known] = await tx<{ id: string }[]>`
    select id from public.messages where restaurant_id = ${restaurantId} and external_id = ${message.externalId}
  `;
  if (known !== undefined) {
    const result = await applyStatusUpdate(
      tx,
      restaurantId,
      message.externalId,
      message.status,
      message.failure ?? null,
    );
    if (result.action === "status_updated" && result.status === "failed") {
      await resendFormAsText(tx, restaurantId, known.id, deps.clock.now());
    }
    return result;
  }
  if (message.direction === "out") return { action: "ignored", reason: "unknown_outbound" };
  if (message.contactAddress === null || !E164.test(message.contactAddress)) {
    return { action: "ignored", reason: "no_phone" };
  }

  const named = await withSavedNeighborhood(tx, restaurantId, message);
  const ingest = await ingestInboundMessage(tx, restaurantId, {
    phone: message.contactAddress,
    body: named.body,
    replyId: message.replyId,
    formAnswers: addressAnswerOf(named),
    externalId: message.externalId,
    receivedAt: message.createdAt,
  });
  if (ingest.messageId === null) return { action: "unchanged" };

  const [customer] = await tx<{ name: string }[]>`
    select name from public.customers where id = ${ingest.customerId} and restaurant_id = ${restaurantId}
  `;
  // Menu order link (FR-239), automatic messages, and the AI turn.
  const { automatic } = await afterInboundMessage(tx, deps, restaurantId, {
    customerId: ingest.customerId,
    customerName: customer?.name ?? message.contactAddress,
    conversationId: ingest.conversationId,
    conversationCreated: ingest.conversationCreated,
    messageId: ingest.messageId,
    body: named.body,
    replyId: message.replyId,
  });
  // message.received (FR-146) was emitted by ingestInboundMessage, in this transaction.
  return { action: "ingested", messageId: ingest.messageId, conversationId: ingest.conversationId, automatic };
}
