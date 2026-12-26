// The address in the chat order (ADR-049, ADR-052): answers to the cart (FR-278, FR-286..FR-288), and the text fallback
// when WhatsApp fails the form after backend-uatis accepted it (FR-279).

import { ADDRESS_TAP_PREFIX, type AddressAnswer, addressKey, applyAddressAnswer, parseAddressTap } from "@mt/core";
import type { Tx } from "@mt/db";

import { loadOrderSettings } from "../orders/order-settings";
import { loadCart, saveCart } from "./cart-store";
import { lockPausedByPerson, storeAiMessage } from "./messages";

/**
 * Copies the unread address answers to the open cart in the order they came, then clears them. A placed
 * cart stays as it is. Then a tap on the address question counts, for the address the cart has now (FR-288).
 */
export async function takeAddressAnswers(tx: Tx, restaurantId: string, conversationId: string): Promise<void> {
  const rows = await tx<{ form_answers: AddressAnswer }[]>`
    select form_answers from public.messages
    where restaurant_id = ${restaurantId} and conversation_id = ${conversationId}
      and direction = 'in' and form_answers is not null
    order by created_at, id`;
  if (rows.length > 0) {
    const cart = await loadCart(tx, restaurantId, conversationId);
    if (cart.status === "open") {
      const { deliveryAddressMethod } = await loadOrderSettings(tx, restaurantId);
      const next = rows.reduce((s, r) => applyAddressAnswer(s, r.form_answers, deliveryAddressMethod), cart.state);
      if (next !== cart.state) await saveCart(tx, restaurantId, conversationId, cart, next);
    }
    await tx`
      update public.messages set form_answers = null
      where restaurant_id = ${restaurantId} and conversation_id = ${conversationId} and form_answers is not null`;
  }
  await takeAddressTap(tx, restaurantId, conversationId);
}

/** The newest tap after the question. It confirms only the address that the question showed. */
async function takeAddressTap(tx: Tx, restaurantId: string, conversationId: string): Promise<void> {
  const [row] = await tx<{ reply_id: string }[]>`
    select m.reply_id from public.ai_carts c
    join public.messages m on m.restaurant_id = c.restaurant_id and m.conversation_id = c.conversation_id
    where c.restaurant_id = ${restaurantId} and c.conversation_id = ${conversationId} and c.status = 'open'
      and m.direction = 'in' and m.created_at > c.address_asked_at and starts_with(m.reply_id, ${ADDRESS_TAP_PREFIX})
    order by m.created_at desc, m.id desc limit 1`;
  const tap = parseAddressTap(row?.reply_id ?? null);
  if (tap === null) return;
  const cart = await loadCart(tx, restaurantId, conversationId);
  if (cart.id === null || cart.status !== "open") return;
  if (tap.kind === "ok") {
    if (tap.key !== cart.addressAskedKey || tap.key !== addressKey(cart.state.address, cart.state.location)) return;
    if (cart.state.addressConfirmed !== tap.key)
      await saveCart(tx, restaurantId, conversationId, cart, { ...cart.state, addressConfirmed: tap.key });
    return;
  }
  // A new address that arrived with the tap is the answer to it, and stays known.
  const same = cart.addressAskedKey === addressKey(cart.state.address, cart.state.location);
  await tx`
    update public.ai_carts set address_asked_key = null, address_asked_at = null
      ${same ? tx`, address_confirmed_key = null` : tx``}
    where id = ${cart.id} and restaurant_id = ${restaurantId}`;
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
