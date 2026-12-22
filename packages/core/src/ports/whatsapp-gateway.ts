// WhatsAppGateway port (ADR-002, ADR-014; FR-100, FR-101). Adapters: UatisGateway (http), FakeGateway.

import type { GatewayForm } from "../ai/address-form";
import type { MessageButtons } from "../ai/buttons";
import type { GatewayMessage, MessageDirection, MessageStatus } from "../uatis-mapping";

export interface SendTextInput {
  /** E.164. */
  readonly to: string;
  /** The sending number in backend-uatis (`phone_number_id`). */
  readonly fromAddress: string;
  readonly body: string;
}

export interface SendTemplateInput {
  readonly to: string;
  readonly fromAddress: string;
  readonly templateName: string;
  readonly language: string;
}

/** FR-265. `body` is the text above the buttons, and the whole message when the buttons are refused. */
export interface SendInteractiveInput extends SendTextInput {
  readonly buttons: MessageButtons;
  /** The backend-uatis form, from `ensureForm`. Needed when `buttons.kind` is `form` (FR-277). */
  readonly formId?: string;
}

export interface SendResult {
  readonly externalId: string;
  readonly status: MessageStatus;
}

export interface ListMessagesInput {
  /** Newest `created_at` seen, minus the 60 second overlap (ADR-002 Amendment 1). */
  readonly from?: Date;
  readonly direction?: MessageDirection;
  /** Opaque cursor from a previous page. */
  readonly cursor?: string | null;
  readonly limit?: number;
}

export interface ListMessagesResult {
  readonly items: readonly GatewayMessage[];
  readonly nextCursor: string | null;
}

export interface ApprovedTemplate {
  readonly name: string;
  readonly language: string;
}

/** `GET /v1/organizations/current` (ADR-021). */
export interface UatisOrganization {
  readonly id: string;
  readonly name: string;
}

/** The backend-uatis webhook events Marmitop subscribes to (ADR-021). */
export type UatisWebhookEventName = "message.created" | "message.updated" | "conversation.updated";

/** ADR-042: push is the only mode. backend-uatis POSTs each event to `url`. */
export type UatisWebhookMode = "push";

export interface CreateWebhookInput {
  readonly mode: "push";
  readonly url: string;
  readonly events: readonly UatisWebhookEventName[];
  readonly description: string | null;
}

/** `POST /v1/webhooks` 201. `secret` is returned this once and never again (backend-uatis FR-051). */
export interface CreatedUatisWebhook {
  readonly id: string;
  readonly mode: UatisWebhookMode;
  readonly url: string | null;
  readonly events: readonly string[];
  readonly status: "active" | "disabled";
  readonly secret: string | null;
}

/** One `GET /v1/webhooks/{id}/deliveries` item (backend-uatis `deliverySchema`). */
export interface UatisWebhookDelivery {
  readonly id: string;
  readonly eventType: string;
  readonly status: "pending" | "delivered" | "failed" | "exhausted";
  readonly attemptNo: number;
  readonly httpStatus: number | null;
  readonly durationMs: number | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
}

export type ConnectionCheck = { readonly ok: true } | { readonly ok: false; readonly error: string };

/**
 * Failures throw `GatewayError`. `sendText`, `sendTemplate`, and `sendInteractive` are at-most-once
 * for the caller once the request has left (ADR-017): the port has no idempotency key.
 */
export interface WhatsAppGateway {
  sendText(input: SendTextInput): Promise<SendResult>;
  sendTemplate(input: SendTemplateInput): Promise<SendResult>;
  /** Reply buttons, a list, or one link (FR-265). A 422 `validation_failed` means that nothing was sent. */
  sendInteractive(input: SendInteractiveInput): Promise<SendResult>;
  /** Finds a form by name, or creates it (FR-277). Creating needs an admin key. Returns its id. */
  ensureForm(form: GatewayForm): Promise<string>;
  /** Shows "digitando…" for an inbound message and marks it as read (FR-271). */
  showTyping(externalId: string): Promise<void>;
  listMessages(input?: ListMessagesInput): Promise<ListMessagesResult>;
  listApprovedTemplates(): Promise<readonly ApprovedTemplate[]>;
  /** FR-086: one cheap call that proves the base URL and key work. */
  testConnection(): Promise<ConnectionCheck>;
  /** The organization the API key belongs to (ADR-021, FR-170). */
  getOrganization(): Promise<UatisOrganization>;
  /** Registers a webhook; needs an admin API key at backend-uatis (FR-170). */
  createWebhook(input: CreateWebhookInput): Promise<CreatedUatisWebhook>;
  /** `{ deleted: false }` when backend-uatis answers 404: the webhook is already gone (FR-171, FR-173). */
  deleteWebhook(webhookId: string): Promise<{ readonly deleted: boolean }>;
  /** Newest first. An unknown webhook throws a 404 GatewayError (FR-178). */
  listWebhookDeliveries(webhookId: string, options?: { readonly limit?: number }): Promise<readonly UatisWebhookDelivery[]>;
  /**
   * `DELETE /v1/connect` with this key: deletes the webhook Connect made and revokes the key
   * (ADR-046, FR-262, FR-263). `{ revoked: false }` when backend-uatis answers 404: the key was
   * not made by Connect, or it is already gone.
   */
  disconnectConnect(): Promise<{ readonly revoked: boolean }>;
}
