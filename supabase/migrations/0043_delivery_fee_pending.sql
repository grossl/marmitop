-- 0043_delivery_fee_pending.sql
--
-- ADR-053, FR-292. An order to a map location is created without a delivery fee. Staff set it later.
-- While the fee is pending, delivery_fee_cents is 0 and total_cents is the items only.

alter table public.orders
  add column delivery_fee_pending boolean not null default false,
  add constraint orders_fee_pending check (
    not delivery_fee_pending or (fulfillment = 'delivery' and delivery_fee_cents = 0));
