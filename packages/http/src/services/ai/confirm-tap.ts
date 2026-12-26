// The Confirmar tap (ADR-048; FR-269, FR-270). It runs in the turn job, after the claim and before
// any model call. The id only names what the customer saw: the cart comes from the conversation,
// and the order needs the same cart, version, and summary.

import type { ConfirmTap } from "@mt/core";
import type { Tx } from "@mt/db";

import type { ServiceDeps } from "../../deps";
import { withPendingFee } from "../whatsapp/automatic";
import { loadCart } from "./cart-store";
import { lockPausedByPerson, storeAiMessage } from "./messages";
import { type AiToolScope, runAiTool } from "./tools";

type ToolCall = { readonly name: string; readonly ok: boolean; readonly error_code: string | null };

export type ConfirmTapResult =
  /** The order exists, and the customer has its message. */
  | { readonly kind: "placed"; readonly tool: ToolCall }
  /** A second tap, or a person has the conversation. Nothing to say. */
  | { readonly kind: "ignored"; readonly tool: null }
  /** No order. `reason` is `outdated` or the error code of `place_order`; the model explains it. */
  | { readonly kind: "failed"; readonly reason: string; readonly tool: ToolCall | null };

export async function confirmByTap(
  tx: Tx,
  deps: ServiceDeps,
  scope: AiToolScope,
  tap: ConfirmTap,
): Promise<ConfirmTapResult> {
  const cart = await loadCart(tx, scope.restaurantId, scope.conversationId);
  if (cart.status === "placed" && cart.id === tap.cartId) return { kind: "ignored", tool: null };
  const current =
    cart.status === "open" &&
    cart.id === tap.cartId &&
    cart.state.version === tap.version &&
    cart.summaryVersion === tap.version;
  if (!current) return { kind: "failed", reason: "outdated", tool: null };
  if (await lockPausedByPerson(tx, scope.restaurantId, scope.conversationId)) return { kind: "ignored", tool: null };

  const placed = await runAiTool(tx, deps, scope, "place_order", {});
  const tool: ToolCall = { name: "place_order", ok: placed.ok, error_code: placed.errorCode };
  if (!placed.ok) return { kind: "failed", reason: placed.errorCode ?? "unknown", tool };
  // FR-212: no automatic message went out, so this text gives the code. It commits with the order.
  if (placed.silencesReply !== true) {
    const { code, delivery_fee } = JSON.parse(placed.content) as { code: string; delivery_fee?: string };
    const text = `Recebemos seu pedido ${code}!`;
    await storeAiMessage(tx, scope.restaurantId, {
      conversationId: scope.conversationId,
      body: delivery_fee === undefined ? text : withPendingFee(text),
      aiRunId: scope.runId,
      at: deps.clock.now(),
    });
  }
  return { kind: "placed", tool };
}
