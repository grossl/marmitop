-- 0040_delivery_fees.sql
--
-- Delivery fee by neighborhood (ADR-050; FR-280 to FR-284; 05.data-model.md).
-- Forward-only (NFR-062). The previous api version runs with these changes in place.
--
--   * restaurant_settings.delivery_fees   [{ "neighborhood": text, "fee_cents": integer }]
--   * mt.public_menu                      also returns delivery_fees

alter table public.restaurant_settings
  add column delivery_fees jsonb not null default '[]'::jsonb,
  add constraint restaurant_settings_delivery_fees_array check (jsonb_typeof(delivery_fees) = 'array');

create or replace function mt.public_menu(p_public_id text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
  select jsonb_build_object(
    'name', r.name,
    'phone', r.phone,
    'timezone', coalesce(s.timezone, 'America/Sao_Paulo'),
    'allow_pickup', coalesce(s.allow_pickup, true),
    'delivery_fee_cents', coalesce(s.delivery_fee_cents, 0),
    'delivery_fees', coalesce(s.delivery_fees, '[]'::jsonb),
    'hours', coalesce((
      select jsonb_agg(jsonb_build_object(
          'weekday', h.weekday,
          'enabled', h.enabled,
          'opens_at', h.opens_at::text,
          'closes_at', h.closes_at::text
        ) order by h.weekday)
      from public.business_hours h
      where h.restaurant_id = r.id
    ), '[]'::jsonb),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', i.id,
          'kind', i.kind,
          'name', i.name,
          'description', i.description,
          'category', i.category,
          'price_cents', i.price_cents,
          'calories', i.calories,
          'volume', i.volume,
          'popular', i.popular,
          'available_weekdays', to_jsonb(i.available_weekdays),
          'image_url', i.image_url,
          'sizes', coalesce((
            select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name, 'price_cents', z.price_cents)
                             order by z.position, z.name)
            from public.menu_item_sizes z
            where z.restaurant_id = r.id and z.menu_item_id = i.id
          ), '[]'::jsonb)
        ) order by i.popular desc, i.name, i.id)
      from public.menu_items i
      where i.restaurant_id = r.id and i.available and i.archived_at is null
    ), '[]'::jsonb)
  )
  from public.restaurants r
  left join public.restaurant_settings s on s.restaurant_id = r.id
  where r.public_id = p_public_id
$fn$;

revoke all on function mt.public_menu(text) from public;
grant execute on function mt.public_menu(text) to app_service;
