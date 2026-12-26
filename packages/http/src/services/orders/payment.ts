// setOrderPaymentMethod (FR-188, ADR-025): staff set "A definir" to a real method, or change it.
// An invoice in progress or authorized carries the method in `pagamentos[]` (08.fiscal-mapping.md),
// so a set method may change only while the order has no active invoice. Every change is audited.

import { AppError } from "@mt/core";
import { type PaymentMethod, setOrderDeliveryFeeSchema, setOrderPaymentMethodSchema } from "@mt/schemas";

import { defineService } from "../../service";
import { writeAudit } from "../admin/internal";

/** The statuses of `order_invoices_one_live_per_order` (migration 0008). */
const ACTIVE_INVOICE_STATUSES = ["queued", "received", "processing", "authorized"];

export const setOrderPaymentMethod = defineService({
  name: "orders.setPaymentMethod",
  minRole: "attendant",
  input: setOrderPaymentMethodSchema,
  run: async ({ tx, ctx, input }): Promise<{ orderId: string; paymentMethod: PaymentMethod }> => {
    const [order] = await tx<{ payment_method: PaymentMethod | null; invoice_active: boolean }[]>`
      select o.payment_method,
        exists (select 1 from public.order_invoices i
                where i.restaurant_id = o.restaurant_id and i.order_id = o.id
                  and i.status = any(${ACTIVE_INVOICE_STATUSES})) as invoice_active
      from public.orders o
      where o.id = ${input.orderId} and o.restaurant_id = ${ctx.restaurantId}
      for update of o
    `;
    if (order === undefined) throw new AppError("not_found", "Order not found.");
    if (order.payment_method !== null && order.invoice_active) {
      throw new AppError("conflict", "The order has an active invoice.", {
        details: [
          {
            path: "paymentMethod",
            code: "invoice_active",
            message: "O pedido tem uma nota fiscal em andamento ou emitida. Cancele a nota para trocar o pagamento.",
          },
        ],
      });
    }
    await tx`
      update public.orders set payment_method = ${input.paymentMethod}, change_for_cents = null
      where id = ${input.orderId} and restaurant_id = ${ctx.restaurantId}
    `;
    await writeAudit(tx, ctx, {
      action: "order.payment_method_set",
      entityType: "order",
      entityId: input.orderId,
      context: { from: order.payment_method, to: input.paymentMethod },
    });
    return { orderId: input.orderId, paymentMethod: input.paymentMethod };
  },
});

export interface OrderDeliveryFeeResult {
  readonly orderId: string;
  readonly deliveryFeeCents: number;
  readonly totalCents: number;
  /** The customer's cash amount no longer covers the total, so it was cleared. */
  readonly changeCleared: boolean;
}

/** FR-292, ADR-053: staff set or correct the delivery fee of an order to a map location. Audited. */
export const setOrderDeliveryFee = defineService({
  name: "orders.setDeliveryFee",
  minRole: "attendant",
  input: setOrderDeliveryFeeSchema,
  run: async ({ tx, ctx, input }): Promise<OrderDeliveryFeeResult> => {
    const [order] = await tx<
      {
        status: string;
        editable: boolean;
        pending: boolean;
        fee: number;
        subtotal: number;
        change_for: number | null;
        invoice_active: boolean;
      }[]
    >`
      select o.status, o.fulfillment = 'delivery' and (o.delivery_fee_pending or o.latitude is not null) as editable,
        o.delivery_fee_pending as pending, o.delivery_fee_cents as fee, o.subtotal_cents as subtotal,
        o.change_for_cents as change_for,
        exists (select 1 from public.order_invoices i
                where i.restaurant_id = o.restaurant_id and i.order_id = o.id
                  and i.status = any(${ACTIVE_INVOICE_STATUSES})) as invoice_active
      from public.orders o
      where o.id = ${input.orderId} and o.restaurant_id = ${ctx.restaurantId}
      for update of o
    `;
    if (order === undefined) throw new AppError("not_found", "Order not found.");
    const refuse = (code: string, message: string) =>
      new AppError("conflict", "The delivery fee cannot change.", {
        details: [{ path: "deliveryFeeCents", code, message }],
      });
    if (!order.editable) throw refuse("not_location", "Só pedidos com localização têm a taxa definida aqui.");
    if (order.status === "cancelado") throw refuse("order_cancelled", "O pedido foi cancelado.");
    if (order.invoice_active)
      throw refuse(
        "invoice_active",
        "O pedido tem uma nota fiscal em andamento ou emitida. Cancele a nota para trocar a taxa.",
      );
    const totalCents = Number(order.subtotal) + input.deliveryFeeCents;
    const changeCleared = order.change_for !== null && Number(order.change_for) < totalCents;
    await tx`
      update public.orders set
        delivery_fee_cents = ${input.deliveryFeeCents}, delivery_fee_pending = false, total_cents = ${totalCents},
        change_for_cents = ${changeCleared ? null : order.change_for}
      where id = ${input.orderId} and restaurant_id = ${ctx.restaurantId}
    `;
    await writeAudit(tx, ctx, {
      action: "order.delivery_fee_set",
      entityType: "order",
      entityId: input.orderId,
      context: { from: order.pending ? null : Number(order.fee), to: input.deliveryFeeCents },
    });
    return { orderId: input.orderId, deliveryFeeCents: input.deliveryFeeCents, totalCents, changeCleared };
  },
});
