// The assistant's tools (12.ai-order-assistant.md "Tools", FR-184..FR-190, FR-195). The scope binds
// the tenant: no tool input names a restaurant, customer, or conversation. Every input is parsed with
// its Zod schema first. Errors return as results, never as throws, so the model can recover.

import {
  type AddressRules,
  type AiPauseReason,
  AppError,
  addressKey,
  addressQuestion,
  applyCartPatch,
  buttonSet,
  type CartAddress,
  type CartChange,
  type CartState,
  CONFIRM_ID_PREFIX,
  checkCartChange,
  checkPlaceOrder,
  confirmButtonId,
  deliveryFeeFor,
  dropShortChange,
  FEE_PENDING_LABEL,
  formatBRL,
  type GeoPoint,
  isCustomerName,
  isFeePending,
  menuLinkButton,
  missingCartFields,
  quoteCart,
  renderOrderSummary,
  summaryButtons,
  toGeoPoint,
} from "@mt/core";
import type { Tx } from "@mt/db";
import {
  emptyToolInputSchema,
  handoffInputSchema,
  replyWithButtonsInputSchema,
  searchMenuInputSchema,
  updateCartInputSchema,
} from "@mt/schemas";
import type { ZodIssue, ZodTypeAny, z } from "zod";

import type { ServiceDeps } from "../../deps";
import { createOrderInTx } from "../orders/create-order";
import { addressRules, loadOrderSettings, type OrderSettings } from "../orders/order-settings";
import { systemCtx } from "../whatsapp/connection";
import { loadCart, type StoredCart, saveCart } from "./cart-store";
import { isRestaurantOpen, loadTodayMenu } from "./menu";
import { loadMenuLink } from "./menu-link";
import { lockPausedByPerson, pauseConversation, storeAiMessage } from "./messages";
import { loadAiSettings } from "./settings";

export interface AiToolScope {
  readonly restaurantId: string;
  readonly conversationId: string;
  readonly customerId: string;
  readonly runId: string;
  /** An earlier tool call in the same model response failed. */
  readonly previousToolFailed?: boolean;
}

export interface AiToolResult {
  readonly ok: boolean;
  readonly content: string;
  readonly errorCode: string | null;
  /** The customer already got this turn's answer from the system (FR-210, FR-212): the turn sends no text. */
  readonly silencesReply?: boolean;
}

type Parsed<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly result: AiToolResult };

const ok = (value: unknown): AiToolResult => ({ ok: true, content: JSON.stringify(value), errorCode: null });
const fail = (code: string, message: string, extra: Readonly<Record<string, unknown>> = {}): AiToolResult => ({
  ok: false,
  content: JSON.stringify({ error: code, message, ...extra }),
  errorCode: code,
});
const incomplete = (cart: CartState, rules: AddressRules): AiToolResult =>
  fail("cart_incomplete", "Fill every missing field first.", { missing: missingCartFields(cart, rules) });

const CHANGE_ERRORS = {
  change_not_cash: "Change is only for dinheiro. Nothing was recorded.",
  change_amount_required: "Ask 'Para quanto?'. Nothing was recorded.",
} as const;

/** FR-292: staff set the fee after the order. */
const feePending = (settings: OrderSettings, cart: CartState): boolean =>
  cart.fulfillment === "delivery" && isFeePending(settings.deliveryAddressMethod, cart.location);

/** The fee of a complete cart, 0 while it is pending. Retirada has no neighborhood, and its total ignores the fee. */
const cartFee = (settings: OrderSettings, cart: CartState): number =>
  feePending(settings, cart) ? 0 : (deliveryFeeFor(settings, cart.address.bairro) ?? settings.deliveryFeeCents);

/** What `place_order` tells the model. A total without the fee would be a wrong promise. */
const orderTotals = (totalCents: number, pending: boolean) =>
  pending
    ? { total: null, items_total: formatBRL(totalCents), delivery_fee: FEE_PENDING_LABEL }
    : { total: formatBRL(totalCents) };

const ADDRESS_FIELDS: readonly string[] = ["location", "logradouro", "numero", "bairro", "address_confirmation"];
const isAddressField = (field: string): boolean => ADDRESS_FIELDS.includes(field);

const MAX_ISSUES = 3;

/**
 * One line per Zod issue: the field path and why it failed. The JSON Schemas the model sees carry
 * no limits (strict tool use), so this is how it learns them. Never echoes the rejected value.
 */
function describeIssue(issue: ZodIssue): string {
  const path = issue.path.length === 0 ? "(input)" : issue.path.map(String).join(".");
  switch (issue.code) {
    case "invalid_value":
      return `${path}: Expected one of ${issue.values.map(String).join(" | ")}`;
    case "invalid_type":
      return `${path}: Expected ${issue.expected}`;
    default:
      return `${path}: ${issue.message}`;
  }
}

function parse<S extends ZodTypeAny>(schema: S, raw: unknown): Parsed<z.output<S>> {
  const r = schema.safeParse(raw);
  if (r.success) return { ok: true, data: r.data };
  const issues = r.error.issues.slice(0, MAX_ISSUES).map(describeIssue).join("; ");
  return { ok: false, result: fail("invalid_input", `Input does not match the schema: ${issues}.`) };
}

/** The first field-error code of an AppError (`item_unavailable`, `pickup_disabled`, …), or its code. */
function codeOf(e: AppError): string {
  return e.details?.[0]?.code ?? e.code;
}

async function searchMenu(tx: Tx, deps: ServiceDeps, scope: AiToolScope, raw: unknown): Promise<AiToolResult> {
  const input = parse(searchMenuInputSchema, raw);
  if (!input.ok) return input.result;
  const { menu, categories } = await loadTodayMenu(tx, deps, scope.restaurantId);
  const q = input.data.query ? input.data.query.toLocaleLowerCase("pt-BR") : null;
  const items = menu
    .filter((m) => q === null || m.name.toLocaleLowerCase("pt-BR").includes(q))
    .slice(0, 40)
    .map((m) => ({
      menu_item_id: m.id,
      name: m.name,
      kind: m.kind,
      category: categories.get(m.id) ?? null,
      price: m.sizes.length === 0 ? formatBRL(m.priceCents) : null,
      sizes: m.sizes.map((s) => ({ size_id: s.id, name: s.name, price: formatBRL(s.priceCents) })),
    }));
  return ok({ items });
}

async function updateCart(tx: Tx, deps: ServiceDeps, scope: AiToolScope, raw: unknown): Promise<AiToolResult> {
  const parsed = parse(updateCartInputSchema, raw);
  if (!parsed.ok) return parsed.result;
  const input = parsed.data;
  const settings = await loadOrderSettings(tx, scope.restaurantId);
  if (input.fulfillment === "pickup" && !settings.allowPickup) return fail("pickup_disabled", "Pickup is turned off.");

  const cart = await loadCart(tx, scope.restaurantId, scope.conversationId);
  // A cart placed in the last 30 minutes keeps its fulfillment and address. Its items and payment start over.
  const base: CartState =
    cart.status === "open"
      ? cart.state
      : {
          ...cart.state,
          lines: [],
          addressConfirmed: null,
          paymentMethod: null,
          changeAnswered: false,
          changeForCents: null,
          version: 1,
        };
  const change: CartChange | null = input.change && {
    needed: input.change.needed,
    amountCents: input.change.amount_brl === null ? null : Math.round(input.change.amount_brl * 100),
  };
  const changeError = checkCartChange(input.payment_method ?? base.paymentMethod, change);
  if (changeError !== null) return fail(changeError, CHANGE_ERRORS[changeError]);
  const patched = applyCartPatch(base, {
    lines:
      input.items?.map((i) => ({
        menuItemId: i.menu_item_id,
        sizeId: i.size_id,
        quantity: i.quantity,
        notes: i.notes,
      })) ?? null,
    fulfillment: input.fulfillment,
    address: input.address,
    customerName: input.customer_name,
    paymentMethod: input.payment_method,
    change,
  });
  const addressed = await withConfirmation(
    tx,
    scope,
    cart,
    await withTypedAddress(tx, scope, await withSavedAddress(tx, scope, patched, settings), input.address?.logradouro),
    input.address_confirmed === true,
  );
  const { menu, weekday } = await loadTodayMenu(tx, deps, scope.restaurantId);
  // FR-282: null until the neighborhood is known. The total then counts the items only.
  const pending = feePending(settings, addressed);
  const fee = pending ? null : deliveryFeeFor(settings, addressed.address.bairro);
  let total: ReturnType<typeof quoteCart>;
  try {
    total = quoteCart({ cart: addressed, menu, deliveryFeeCents: fee ?? 0, weekday });
  } catch (e) {
    if (e instanceof AppError) return fail(codeOf(e), "An item is not on today's menu or needs a valid size.");
    throw e;
  }
  if (change?.needed && change.amountCents !== null && change.amountCents < total.totalCents) {
    const text = formatBRL(total.totalCents);
    return fail("change_too_low", `The amount must cover the total, ${text}. Nothing was recorded.`, { total: text });
  }
  const next = dropShortChange(addressed, total.totalCents);
  await saveCart(tx, scope.restaurantId, scope.conversationId, cart, next);
  // FR-216: an empty saved name (it equals the phone) takes the name at once; a saved name stays.
  if (isCustomerName(input.customer_name)) await saveCustomerName(tx, scope, input.customer_name.trim());
  const delivery = next.fulfillment === "delivery";
  return ok({
    items: total.items.map((i) => ({
      name: i.name,
      size: i.sizeName,
      quantity: i.qty,
      line_total: formatBRL(i.lineTotalCents),
      notes: i.notes,
    })),
    fulfillment: next.fulfillment,
    address: next.address,
    ...(next.location === null ? {} : { location: "received" }),
    payment_method: next.paymentMethod,
    change_for: next.changeForCents === null ? null : formatBRL(next.changeForCents),
    subtotal: formatBRL(total.subtotalCents),
    delivery_fee: pending ? FEE_PENDING_LABEL : delivery && fee !== null ? formatBRL(fee) : null,
    total: delivery ? (fee === null ? null : formatBRL(total.subtotalCents + fee)) : formatBRL(total.subtotalCents),
    missing: missingCartFields(next, addressRules(settings)),
  });
}

/** FR-216, FR-275: fills an empty saved name: the phone, or text with no letter. A real name stays. */
async function saveCustomerName(tx: Tx, scope: AiToolScope, name: string): Promise<void> {
  const [saved] = await tx<{ name: string; phone: string }[]>`
    select name, phone from public.customers
    where id = ${scope.customerId} and restaurant_id = ${scope.restaurantId}`;
  if (saved === undefined || (saved.name !== saved.phone && isCustomerName(saved.name))) return;
  await tx`
    update public.customers set name = ${name}
    where id = ${scope.customerId} and restaurant_id = ${scope.restaurantId}`;
}

// FR-217: an empty delivery address takes the customer's saved address, so a returning customer is not
// asked again. The summary shows it, and an address from the customer replaces it in the cart.
// With `location`, the saved pin comes along (FR-288).
async function withSavedAddress(
  tx: Tx,
  scope: AiToolScope,
  cart: CartState,
  settings: OrderSettings,
): Promise<CartState> {
  const { logradouro, numero, bairro, complemento } = cart.address;
  // A number or complement alone ("número 9") belongs to the saved street. A neighborhood means another address.
  if (cart.fulfillment !== "delivery" || cart.location !== null || logradouro !== null || bairro !== null) return cart;
  const saved = await loadSavedAddress(tx, scope);
  const location = settings.deliveryAddressMethod === "location" ? saved.location : null;
  if (saved.address.logradouro === null && location === null) return cart;
  return applyCartPatch(cart, {
    address: {
      ...saved.address,
      numero: numero ?? saved.address.numero,
      complemento: complemento ?? saved.address.complemento,
    },
    location,
  });
}

interface SavedAddress {
  readonly address: CartAddress;
  readonly location: GeoPoint | null;
}

async function loadSavedAddress(tx: Tx, scope: AiToolScope): Promise<SavedAddress> {
  const [r] = await tx<(CartAddress & { latitude: number | null; longitude: number | null })[]>`
    select logradouro, numero, bairro, complemento, latitude, longitude from public.customers
    where id = ${scope.customerId} and restaurant_id = ${scope.restaurantId}`;
  return {
    address: {
      logradouro: r?.logradouro || null,
      numero: r?.numero ?? null,
      bairro: r?.bairro ?? null,
      complemento: r?.complemento ?? null,
    },
    location: toGeoPoint(r?.latitude, r?.longitude),
  };
}

/** FR-288: a street that the customer typed in this order needs no question. The saved street does. */
async function withTypedAddress(
  tx: Tx,
  scope: AiToolScope,
  cart: CartState,
  typed: string | null | undefined,
): Promise<CartState> {
  if (!typed?.trim()) return cart;
  const fold = (v: string | null) => v?.trim().toLocaleLowerCase("pt-BR") ?? null;
  const saved = await loadSavedAddress(tx, scope);
  if (fold(typed) === fold(saved.address.logradouro)) return cart;
  return { ...cart, addressConfirmed: addressKey(cart.address, cart.location) };
}

/**
 * FR-288: a typed "sim" counts only when the server asked about this same address and the customer wrote
 * since. Otherwise the claim is dropped, and `missing` still has `address_confirmation`.
 */
async function withConfirmation(
  tx: Tx,
  scope: AiToolScope,
  stored: StoredCart,
  cart: CartState,
  agreed: boolean,
): Promise<CartState> {
  const key = addressKey(cart.address, cart.location);
  if (!agreed || stored.status !== "open" || stored.addressAskedKey !== key || stored.addressAskedAt === null)
    return cart;
  const [after] = await tx<{ n: number }[]>`
    select count(*)::int as n from public.messages
    where restaurant_id = ${scope.restaurantId} and conversation_id = ${scope.conversationId}
      and direction = 'in' and created_at > ${stored.addressAskedAt}`;
  return (after?.n ?? 0) > 0 ? { ...cart, addressConfirmed: key } : cart;
}

/** FR-288: the server asks about the address the cart has now, and remembers which one it was. */
async function sendAddressConfirmation(
  tx: Tx,
  deps: ServiceDeps,
  scope: AiToolScope,
  raw: unknown,
): Promise<AiToolResult> {
  const parsed = parse(emptyToolInputSchema, raw);
  if (!parsed.ok) return parsed.result;
  const cart = await loadCart(tx, scope.restaurantId, scope.conversationId);
  const settings = await loadOrderSettings(tx, scope.restaurantId);
  const missing = cart.status === "open" ? missingCartFields(cart.state, addressRules(settings)) : [];
  if (cart.id === null || !missing.includes("address_confirmation"))
    return fail("not_needed", "There is no complete, unconfirmed delivery address.", { missing });
  if (await lockPausedByPerson(tx, scope.restaurantId, scope.conversationId))
    return fail("paused", "A person has the conversation. End your turn with no text.");
  const now = deps.clock.now();
  const saved = await loadSavedAddress(tx, scope);
  const key = addressKey(cart.state.address, cart.state.location);
  const question = addressQuestion(cart.state, key === addressKey(saved.address, saved.location));
  await storeAiMessage(tx, scope.restaurantId, {
    conversationId: scope.conversationId,
    body: question.body,
    aiRunId: scope.runId,
    at: now,
    interactive: question.interactive,
  });
  await tx`
    update public.ai_carts set address_asked_key = ${question.key}, address_asked_at = ${now}
    where id = ${cart.id} and restaurant_id = ${scope.restaurantId}`;
  return {
    ...ok({ sent: true, note: "The customer received the address question. End your turn with no text." }),
    silencesReply: true,
  };
}

async function sendOrderSummary(tx: Tx, deps: ServiceDeps, scope: AiToolScope, raw: unknown): Promise<AiToolResult> {
  const parsed = parse(emptyToolInputSchema, raw);
  if (!parsed.ok) return parsed.result;
  const now = deps.clock.now();
  const cart = await loadCart(tx, scope.restaurantId, scope.conversationId);
  const { fulfillment, paymentMethod } = cart.state;
  const settings = await loadOrderSettings(tx, scope.restaurantId);
  const rules = addressRules(settings);
  if (
    cart.id === null ||
    cart.status !== "open" ||
    missingCartFields(cart.state, rules).length > 0 ||
    fulfillment === null ||
    paymentMethod === null
  )
    return incomplete(cart.state, rules);
  const { menu, weekday } = await loadTodayMenu(tx, deps, scope.restaurantId);
  let total: ReturnType<typeof quoteCart>;
  try {
    total = quoteCart({ cart: cart.state, menu, deliveryFeeCents: cartFee(settings, cart.state), weekday });
  } catch (e) {
    if (e instanceof AppError) return fail(codeOf(e), "An item is no longer on today's menu.");
    throw e;
  }
  const current = dropShortChange(cart.state, total.totalCents);
  if (current !== cart.state) {
    await saveCart(tx, scope.restaurantId, scope.conversationId, cart, current);
    return incomplete(current, rules);
  }
  const body = renderOrderSummary({
    total,
    fulfillment,
    address: cart.state.address,
    location: cart.state.location,
    feePending: feePending(settings, cart.state),
    payment: { method: paymentMethod, changeForCents: cart.state.changeForCents },
  });
  const messageId = await storeAiMessage(tx, scope.restaurantId, {
    conversationId: scope.conversationId,
    body,
    aiRunId: scope.runId,
    at: now,
    // The id holds the version that the update below writes to summary_version.
    interactive: summaryButtons(cart.id, cart.state.version, body),
  });
  await tx`
    update public.ai_carts set summary_message_id = ${messageId}, summary_version = version, summary_sent_at = ${now}
    where id = ${cart.id} and restaurant_id = ${scope.restaurantId}
  `;
  return {
    ...ok({
      sent: true,
      note: "The customer received the summary. It already asks whether you can confirm the order. End your turn with no text.",
    }),
    silencesReply: true,
  };
}

async function placeOrder(tx: Tx, deps: ServiceDeps, scope: AiToolScope, raw: unknown): Promise<AiToolResult> {
  const parsed = parse(emptyToolInputSchema, raw);
  if (!parsed.ok) return parsed.result;
  const now = deps.clock.now();
  const cart = await loadCart(tx, scope.restaurantId, scope.conversationId);

  // Idempotent: a cart placed in the last 30 minutes answers with its order.
  if (cart.status === "placed" && cart.orderId !== null) {
    const [o] = await tx<{ code: string; status: string; total_cents: number; delivery_fee_pending: boolean }[]>`
      select code, status, total_cents, delivery_fee_pending from public.orders
      where id = ${cart.orderId} and restaurant_id = ${scope.restaurantId}`;
    if (o !== undefined) {
      const notified = await customerNotified(tx, scope.restaurantId, cart.orderId);
      return {
        ...ok({
          code: o.code,
          status: o.status,
          ...orderTotals(o.total_cents, o.delivery_fee_pending),
          customer_notified: notified,
        }),
        silencesReply: notified,
      };
    }
  }
  const fulfillment = cart.state.fulfillment;
  if (cart.id === null || fulfillment === null) {
    return fail("not_confirmed", "Send the summary and wait for the customer.");
  }

  // FR-270: a tap on an old Confirmar button is not a confirmation. A typed answer counts as before.
  const [after] = await tx<{ n: number }[]>`
    select count(*)::int as n from public.messages m
    join public.messages s on s.id = ${cart.summaryMessageId} and s.restaurant_id = m.restaurant_id
    where m.restaurant_id = ${scope.restaurantId} and m.conversation_id = ${scope.conversationId}
      and m.direction = 'in' and m.created_at > s.created_at
      and (m.reply_id is null or not starts_with(m.reply_id, ${CONFIRM_ID_PREFIX})
        or m.reply_id = ${confirmButtonId(cart.id, cart.state.version)})
  `;
  const guard = checkPlaceOrder({
    status: cart.status,
    version: cart.state.version,
    summaryVersion: cart.summaryVersion,
    summarySentAt: cart.summarySentAt,
    inboundAfterSummary: (after?.n ?? 0) > 0,
    open: await isRestaurantOpen(tx, scope.restaurantId, now),
    now,
  });
  if (!guard.ok) {
    return fail(
      guard.code,
      guard.code === "closed" ? "The restaurant is closed now." : "The customer has not confirmed the latest summary.",
    );
  }

  // FR-273, FR-274: this also covers a cart whose summary went out before the payment rules.
  const orderSettings = await loadOrderSettings(tx, scope.restaurantId);
  const rules = addressRules(orderSettings);
  if (missingCartFields(cart.state, rules).length > 0) return incomplete(cart.state, rules);
  const { menu, weekday } = await loadTodayMenu(tx, deps, scope.restaurantId);
  try {
    const quote = quoteCart({ cart: cart.state, menu, deliveryFeeCents: cartFee(orderSettings, cart.state), weekday });
    const current = dropShortChange(cart.state, quote.totalCents);
    if (current !== cart.state) {
      await saveCart(tx, scope.restaurantId, scope.conversationId, cart, current);
      return incomplete(current, rules);
    }
  } catch (e) {
    if (e instanceof AppError) return fail(codeOf(e), "An item is no longer on today's menu.");
    throw e;
  }

  const delivery = fulfillment === "delivery";
  const { address, location } = cart.state;
  // FR-187: fill an empty saved name before the order, so the order_received message that
  // createOrderInTx writes greets the customer by name. A new customer's name is their phone
  // (ingest-inbound.ts). A saved name is never replaced.
  const name = cart.state.customerName;
  if (name !== null) {
    await saveCustomerName(tx, scope, name);
  }

  let created: Awaited<ReturnType<typeof createOrderInTx>>;
  try {
    created = await createOrderInTx(tx, deps, systemCtx(scope.restaurantId), {
      customerId: scope.customerId,
      items: cart.state.lines.map((l) => ({
        menuItemId: l.menuItemId,
        sizeId: l.sizeId,
        qty: l.quantity,
        notes: l.notes,
      })),
      fulfillment,
      cep: null,
      logradouro: delivery ? address.logradouro : null,
      numero: delivery ? address.numero : null,
      complemento: delivery ? address.complemento : null,
      bairro: delivery ? address.bairro : null,
      location: delivery ? location : null,
      cidade: null,
      uf: null,
      codigoMunicipio: null,
      paymentMethod: cart.state.paymentMethod,
      changeForCents: cart.state.changeForCents,
      notes: null,
      source: "whatsapp",
      conversationId: scope.conversationId,
      requireConfirmation: true,
      // FR-213, ADR-036: confirmed at once; order_received says so, and no order_confirmed follows.
      confirmOnCreate: (await loadAiSettings(tx, scope.restaurantId)).autoConfirmOrders,
    });
  } catch (e) {
    if (e instanceof AppError) return fail(codeOf(e), "The order was refused. Check the items and the address.");
    throw e;
  }

  await tx`update public.orders set ai_run_id = ${scope.runId} where id = ${created.id} and restaurant_id = ${scope.restaurantId}`;
  await tx`
    update public.ai_carts set status = 'placed', order_id = ${created.id}
    where id = ${cart.id} and restaurant_id = ${scope.restaurantId}`;
  if (delivery && location !== null) await savePin(tx, scope, address, location);
  // FR-187: fill empty saved address fields from a delivery cart; a saved value is never replaced.
  else if (delivery) {
    await tx`
      update public.customers set
        logradouro = coalesce(logradouro, ${address.logradouro}::text),
        numero = coalesce(numero, ${address.numero}::text),
        complemento = coalesce(complemento, ${address.complemento}::text),
        bairro = coalesce(bairro, ${address.bairro}::text)
      where id = ${scope.customerId} and restaurant_id = ${scope.restaurantId}
        -- Never mix two addresses: fill the gaps only when the street is the same.
        and ((logradouro is null and latitude is null) or lower(logradouro) = lower(${address.logradouro}::text))
    `;
  }
  const status = created.status;
  const notified = await customerNotified(tx, scope.restaurantId, created.id);
  return {
    ...ok({
      code: created.code,
      status,
      ...orderTotals(created.totalCents, created.feePending),
      delivery_estimate_minutes: orderSettings.showDeliveryEstimate ? orderSettings.deliveryEstimateMinutes : null,
      customer_notified: notified,
    }),
    silencesReply: notified,
  };
}

/** FR-290: a confirmed pin replaces the whole saved address. The city fields stay only for the same place. */
async function savePin(tx: Tx, scope: AiToolScope, address: CartAddress, location: GeoPoint): Promise<void> {
  const saved = await loadSavedAddress(tx, scope);
  if (addressKey(saved.address, saved.location) === addressKey(address, location)) return;
  const samePlace = saved.location?.latitude === location.latitude && saved.location.longitude === location.longitude;
  await tx`
    update public.customers set
      logradouro = ${address.logradouro}, numero = ${address.numero}, complemento = ${address.complemento},
      bairro = ${address.bairro}, latitude = ${location.latitude}, longitude = ${location.longitude},
      ${samePlace ? tx`` : tx`cep = null, cidade = null, uf = null, codigo_municipio = null,`}
      updated_at = now()
    where id = ${scope.customerId} and restaurant_id = ${scope.restaurantId}`;
}

/** FR-212: an automatic message for the order (order_received, order_confirmed) is queued, not failed. */
async function customerNotified(tx: Tx, restaurantId: string, orderId: string): Promise<boolean> {
  const [r] = await tx<{ n: number }[]>`
    select count(*)::int as n from public.messages
    where restaurant_id = ${restaurantId} and order_id = ${orderId}
      and automatic_kind is not null and status <> 'failed'`;
  return (r?.n ?? 0) > 0;
}

// FR-265..FR-267: the model writes the text and picks a set; the server writes the buttons.
async function replyWithButtons(tx: Tx, deps: ServiceDeps, scope: AiToolScope, raw: unknown): Promise<AiToolResult> {
  const parsed = parse(replyWithButtonsInputSchema, raw);
  if (!parsed.ok) return parsed.result;
  const { text, buttons } = parsed.data;
  // The cart before the conversation, as every tool locks them.
  const cart = await loadCart(tx, scope.restaurantId, scope.conversationId);
  if (await lockPausedByPerson(tx, scope.restaurantId, scope.conversationId))
    return fail("paused", "A person has the conversation. End your turn with no text.");
  const [own] = await tx<{ n: number }[]>`
    select count(*)::int as n from public.messages
    where restaurant_id = ${scope.restaurantId} and ai_run_id = ${scope.runId}`;
  if ((own?.n ?? 0) > 0) return fail("already_replied", "This turn already sent a message. End it with no text.");
  if (scope.previousToolFailed === true)
    return fail("previous_tool_failed", "A tool before this one failed. Read its error first.");

  // A placed cart is finished: the next order starts empty.
  const state = cart.status === "open" ? cart.state : { ...cart.state, lines: [] };
  const empty = state.lines.length === 0;
  const notNeeded = fail("not_needed", "The cart is empty, or this answer is already known. Reply with plain text.");
  let interactive: ReturnType<typeof buttonSet>;
  if (buttons === "menu") {
    const link = await loadMenuLink(tx, deps, scope.restaurantId);
    if (link === null) return fail("menu_link_unavailable", "There is no menu link. Reply with plain text.");
    interactive = menuLinkButton(link);
  } else {
    if (buttons === "fulfillment") {
      if (empty || state.fulfillment !== null) return notNeeded;
      const { allowPickup } = await loadOrderSettings(tx, scope.restaurantId);
      if (!allowPickup) return fail("pickup_disabled", "Only Entrega is available. Reply with plain text.");
    }
    // FR-294: with a complete address by location, the model once sent the payment question with this form.
    // "Outro endereço" makes the address incomplete again. Another change comes as a new pin or as text.
    if (buttons === "address" || buttons === "address_details") {
      const rules = addressRules(await loadOrderSettings(tx, scope.restaurantId));
      const missing = missingCartFields(state, rules);
      if (rules.method === "location" && !empty && state.fulfillment === "delivery" && !missing.some(isAddressField))
        return fail(
          "not_needed",
          missing.includes("payment_method")
            ? 'The address is complete. To ask how the customer will pay, call reply_with_buttons again with buttons "payment". For another address, ask in plain text.'
            : "The address is complete. Go on with `missing`. For another address, ask in plain text.",
          { missing },
        );
    }
    // With the method `form`, a known address does not refuse the form: the customer may want another one.
    if (buttons === "address" && (empty || state.fulfillment !== "delivery"))
      return fail("not_needed", "The address form is only for Entrega, with items in the cart. Reply with plain text.");
    if (buttons === "address_details") {
      if (empty || state.fulfillment !== "delivery" || (state.location === null && state.address.logradouro === null))
        return fail("not_needed", "This form completes a map location. Ask for the location in plain text first.");
    }
    if (buttons === "payment" && (empty || state.paymentMethod !== null)) return notNeeded;
    if (buttons === "change" && (empty || state.paymentMethod !== "dinheiro" || state.changeAnswered)) return notNeeded;
    interactive = buttonSet(buttons);
  }
  await storeAiMessage(tx, scope.restaurantId, {
    conversationId: scope.conversationId,
    body: text,
    aiRunId: scope.runId,
    at: deps.clock.now(),
    interactive,
  });
  return {
    ...ok({ sent: true, note: "The customer received your message with the buttons. End your turn with no text." }),
    silencesReply: true,
  };
}

async function handoff(tx: Tx, deps: ServiceDeps, scope: AiToolScope, raw: unknown): Promise<AiToolResult> {
  const parsed = parse(handoffInputSchema, raw);
  if (!parsed.ok) return parsed.result;
  const reason: AiPauseReason = parsed.data.reason;
  await pauseConversation(
    tx,
    scope.restaurantId,
    scope.conversationId,
    reason,
    parsed.data.note || null,
    deps.clock.now(),
  );
  return ok({ paused: true });
}

type Handler = (tx: Tx, deps: ServiceDeps, scope: AiToolScope, raw: unknown) => Promise<AiToolResult>;

const HANDLERS: ReadonlyMap<string, Handler> = new Map<string, Handler>([
  ["search_menu", searchMenu],
  ["update_cart", updateCart],
  ["send_address_confirmation", sendAddressConfirmation],
  ["send_order_summary", sendOrderSummary],
  ["place_order", placeOrder],
  ["reply_with_buttons", replyWithButtons],
  ["handoff_to_human", handoff],
]);

/** Runs one model tool call inside the caller's transaction. Unknown names and bad input return as results. */
export async function runAiTool(
  tx: Tx,
  deps: ServiceDeps,
  scope: AiToolScope,
  name: string,
  raw: unknown,
): Promise<AiToolResult> {
  const handler = HANDLERS.get(name);
  if (handler === undefined) return fail("unknown_tool", "No tool by that name.");
  return handler(tx, deps, scope, raw);
}
