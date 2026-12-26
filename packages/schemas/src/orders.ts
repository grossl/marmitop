// Order requests (06.api-spec.md "Orders", FR-017, FR-021, FR-030..FR-037, FR-142).
// The client sends ids, sizes, and quantities. It never sends prices, totals, status, or source (ADR-006, ADR-017).

import { type ErrorDetail, ORDER_STATUSES } from "@mt/core";
import { z } from "zod";
import {
  addressShapeCamel,
  addressShapeSnake,
  centsSchema,
  optionalOf,
  paginationQuerySchema,
  phoneSchema,
  searchTermSchema,
  uuidSchema,
} from "./common";

export const PAYMENT_METHODS = ["pix", "dinheiro", "cartao_credito", "cartao_debito"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const FULFILLMENTS = ["delivery", "pickup"] as const;
export const ORDER_SOURCES = ["counter", "phone", "whatsapp", "api", "menu"] as const;
/** Sources a dashboard user can pick. The server sets `api` for API-key calls and `menu` for the public menu (ADR-031). */
export const DASHBOARD_ORDER_SOURCES = ["counter", "phone", "whatsapp"] as const;

const qtySchema = z.number().int().min(1).max(99);
const itemNotes = optionalOf(z.string().trim().max(280));
const orderNotes = optionalOf(z.string().trim().max(1000));
const changeSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullish();

export const orderItemBodySchema = z
  .object({
    menu_item_id: uuidSchema,
    size_id: uuidSchema.nullish(),
    qty: qtySchema,
    notes: itemNotes,
  })
  .strict();

export const orderItemActionSchema = z
  .object({
    menuItemId: uuidSchema,
    sizeId: uuidSchema.nullish(),
    qty: qtySchema,
    notes: itemNotes,
  })
  .strict();

/** FR-035: change applies to cash only. */
function changeFor<T extends { payment_method?: string; paymentMethod?: string }>(
  v: T,
  change: number | null | undefined,
) {
  return (v.payment_method ?? v.paymentMethod) === "dinheiro" ? (change ?? null) : null;
}

/** `POST /v1/orders`. Address parts left out are copied from the customer by the service. */
export const createOrderBodySchema = z
  .object({
    customer_id: uuidSchema,
    fulfillment: z.enum(FULFILLMENTS),
    ...addressShapeSnake,
    payment_method: z.enum(PAYMENT_METHODS),
    change_for_cents: changeSchema,
    notes: orderNotes,
    items: z.array(orderItemBodySchema).min(1).max(100),
  })
  .strict()
  .transform((v) => ({ ...v, change_for_cents: changeFor(v, v.change_for_cents) }));

/**
 * FR-034: run after the service copies missing address parts from the customer. A delivery order
 * needs `logradouro` and `bairro`. Returns field errors, empty when fine.
 */
export function assertDeliveryAddress(input: {
  readonly fulfillment: "delivery" | "pickup";
  readonly logradouro?: string | null;
  readonly bairro?: string | null;
}): ErrorDetail[] {
  if (input.fulfillment !== "delivery") return [];
  const details: ErrorDetail[] = [];
  if (!input.logradouro?.trim()) details.push({ path: "logradouro", code: "required", message: "Informe a rua." });
  if (!input.bairro?.trim()) details.push({ path: "bairro", code: "required", message: "Informe o bairro." });
  return details;
}

/** `createOrder` Server Action. The service checks the delivery address: a saved map pin needs no street (FR-289). */
export const createOrderActionSchema = z
  .object({
    customerId: uuidSchema,
    items: z.array(orderItemActionSchema).min(1).max(100),
    fulfillment: z.enum(FULFILLMENTS),
    ...addressShapeCamel,
    paymentMethod: z.enum(PAYMENT_METHODS),
    changeForCents: changeSchema,
    notes: orderNotes,
    source: z.enum(DASHBOARD_ORDER_SOURCES),
    conversationId: optionalOf(uuidSchema),
  })
  .transform((v) => ({ ...v, changeForCents: changeFor(v, v.changeForCents) }));

/**
 * The public menu checkout (ADR-031, ADR-033, FR-230–233). No session and no phone: the
 * restaurant comes from the page's `public_id`, the customer from the WhatsApp message that
 * carries the draft. Prices are never sent (ADR-006).
 */
export const publicOrderSchema = z
  .object({
    name: z.string().trim().min(1, "Informe seu nome.").max(120),
    items: z.array(orderItemActionSchema).min(1, "Adicione um item.").max(50),
    fulfillment: z.enum(FULFILLMENTS),
    logradouro: addressShapeCamel.logradouro,
    numero: addressShapeCamel.numero,
    complemento: addressShapeCamel.complemento,
    bairro: addressShapeCamel.bairro,
    paymentMethod: z.enum(PAYMENT_METHODS),
    changeForCents: changeSchema,
    notes: orderNotes,
  })
  .strict()
  .superRefine((v, ctx) => {
    for (const d of assertDeliveryAddress(v)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [d.path], message: d.message, params: { code: d.code } });
    }
  })
  .transform((v) => ({ ...v, changeForCents: changeFor(v, v.changeForCents) }));

/** FR-188: staff set the payment method of an order that has none ("A definir"), or change it. */
export const setOrderPaymentMethodSchema = z.object({
  orderId: uuidSchema,
  paymentMethod: z.enum(PAYMENT_METHODS),
});

/** FR-292: staff set the delivery fee of an order to a map location. */
export const setOrderDeliveryFeeSchema = z.object({ orderId: uuidSchema, deliveryFeeCents: centsSchema.max(100_000) });

const reasonSchema = z.string().trim().max(500);

/** `PATCH /v1/orders/{id}`: status only. */
export const patchOrderBodySchema = z
  .object({ status: z.enum(ORDER_STATUSES), reason: reasonSchema.optional() })
  .strict();

export const changeOrderStatusActionSchema = z.object({
  orderId: uuidSchema,
  toStatus: z.enum(ORDER_STATUSES),
  reason: reasonSchema.optional(),
});

export const cancelOrderActionSchema = z.object({ orderId: uuidSchema, reason: reasonSchema.optional() });

const isoTimestamp = z.string().datetime({ offset: true });

/** `GET /v1/orders` and the board search. */
export const listOrdersQuerySchema = z
  .object({
    status: z.enum(ORDER_STATUSES).optional(),
    source: z.enum(ORDER_SOURCES).optional(),
    customer_id: uuidSchema.optional(),
    from: isoTimestamp.optional(),
    to: isoTimestamp.optional(),
    q: searchTermSchema.optional(),
  })
  .merge(paginationQuerySchema);

export const getOrderKpisSchema = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Dia inválido.");

/** `listOrders` Server Action (Appendix A): board data. `day` is the restaurant-local calendar day. */
export const listOrdersActionSchema = z.object({
  q: searchTermSchema.optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  day: dayString.optional(),
});

/** `getOrder` Server Action. */
export const getOrderActionSchema = z.object({ orderId: uuidSchema });

/** Customer picker search for the new-order screen (FR-030). `ids` pins customers that must be in the result. */
export const lookupCustomersActionSchema = z.object({
  q: searchTermSchema.optional(),
  ids: z.array(uuidSchema).max(5).optional(),
});

/** FR-030: create a customer inline with a name and a phone. Full customer CRUD lives in the customers services. */
export const quickCreateCustomerActionSchema = z.object({
  name: z.string().trim().min(1, "Informe o nome.").max(120),
  phone: phoneSchema,
});
