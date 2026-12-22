// The address form in the chat order (ADR-049): answers to the cart (FR-278), and the text fallback
// when WhatsApp fails the form after backend-uatis accepted it (FR-279).

import { applyAddressForm, type CartAddress } from "@mt/core";
import type { Tx } from "@mt/db";

import { loadCart, saveCart } from "./cart-store";
import { lockPausedByPerson, storeAiMessage } from "./messages";

/** Copies the newest unread form answers to the open cart, then clears them. A placed cart stays as it is. */
export async function takeAddressForm(tx: Tx, restaurantId: string, conversationId: string): Promise<void> {
  const rows = await tx<{ form_answers: CartAddress }[]>`
    select form_answers from public.messages
    where restaurant_id = ${restaurantId} and conversation_id = ${conversationId}
      and direction = 'in' and form_answers is not null
    order by created_at desc, id desc`;
  const latest = rows[0];
  if (latest === undefined) return;
  const cart = await loadCart(tx, restaurantId, conversationId);
  if (cart.status === "open") {
    const next = applyAddressForm(cart.state, latest.form_answers);
    if (next.version !== cart.state.version) await saveCart(tx, restaurantId, conversationId, cart, next);
  }
  await tx`
    update public.messages set form_answers = null
    where restaurant_id = ${restaurantId} and conversation_id = ${conversationId} and form_answers is not null`;
}

/** Sends the text of a failed form once, unless the customer wrote since or a person has the chat. */
export async function resendFormAsText(tx: Tx, restaurantId: string, messageId: string, now: Date): Promise<void> {
  const [form] = await tx<{ conversation_id: string; body: string; ai_run_id: string }[]>`
    select m.conversation_id, m.body, m.ai_run_id from public.messages m
    where m.id = ${messageId} and m.restaurant_id = ${restaurantId}
      and m.interactive->>'kind' = 'form' and m.ai_run_id is not null
      and not exists (
        select 1 from public.messages later
        where later.restaurant_id = m.restaurant_id and later.conversation_id = m.conversation_id
          and later.direction = 'in' and later.created_at > m.created_at)`;
  if (form === undefined) return;
  if (await lockPausedByPerson(tx, restaurantId, form.conversation_id)) return;
  await storeAiMessage(tx, restaurantId, {
    conversationId: form.conversation_id,
    body: form.body,
    aiRunId: form.ai_run_id,
    at: now,
  });
}
