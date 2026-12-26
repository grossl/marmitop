-- 0042_delivery_location.sql
--
-- Delivery address by location (ADR-052; FR-285 to FR-291; 05.data-model.md).
-- Forward-only (NFR-062). The previous api version runs with these changes in place.
--
--   * restaurant_settings.delivery_address_method   `form` or `location`
--   * customers, orders, ai_carts                   latitude and longitude of the pin
--   * ai_carts.address_*                            what the customer was asked to confirm, and confirmed
--   * orders_delivery_address                       a pin replaces the street and the neighborhood
--   * mt.clear_moved_location                       a new saved street drops the old pin

alter table public.restaurant_settings
  add column delivery_address_method text not null default 'form'
    check (delivery_address_method in ('form', 'location'));

alter table public.customers
  add column latitude double precision,
  add column longitude double precision,
  add constraint customers_location check (
    (latitude is null and longitude is null)
    or (latitude is not null and longitude is not null
        and latitude between -90 and 90 and longitude between -180 and 180));

alter table public.orders
  add column latitude double precision,
  add column longitude double precision,
  add constraint orders_location check (
    (latitude is null and longitude is null)
    or (latitude is not null and longitude is not null
        and latitude between -90 and 90 and longitude between -180 and 180)),
  drop constraint orders_delivery_address,
  add constraint orders_delivery_address check (
    fulfillment = 'pickup' or latitude is not null or (logradouro is not null and bairro is not null));

alter table public.ai_carts
  add column latitude double precision,
  add column longitude double precision,
  add column address_asked_key text,
  add column address_asked_at timestamptz,
  add column address_confirmed_key text,
  add constraint ai_carts_location check (
    (latitude is null and longitude is null)
    or (latitude is not null and longitude is not null
        and latitude between -90 and 90 and longitude between -180 and 180));

-- FR-290. Every path that edits a customer passes here: dashboard, public API, invoice form.
-- A first street keeps the pin: "Emitir NF" adds the street of the same place.
create or replace function mt.clear_moved_location()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $fn$
begin
  if old.logradouro is not null and new.logradouro is not null
     and lower(new.logradouro) <> lower(old.logradouro)
     and new.latitude is not distinct from old.latitude
     and new.longitude is not distinct from old.longitude then
    new.latitude := null;
    new.longitude := null;
  end if;
  return new;
end
$fn$;
revoke all on function mt.clear_moved_location() from public;

create trigger customers_clear_moved_location
  before update of logradouro on public.customers
  for each row execute function mt.clear_moved_location();
