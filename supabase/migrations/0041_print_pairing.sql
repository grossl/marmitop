-- 0041_print_pairing.sql
--
-- The print app pairs through the browser (ADR-051; FR-255..FR-257;
-- 05.data-model.md "print_pairings"). Forward-only (NFR-062).
--
--   * api_keys.scope             `print` keys reach /v1/print-jobs only
--   * mt.api_key_lookup          also returns the scope
--   * print_pairings             one approval, valid for 5 minutes; hashes only
--   * mt.redeem_print_pairing    trades an approval for a print key, once

alter table public.api_keys
  add column if not exists scope text not null default 'full' check (scope in ('full', 'print'));

-- A new result column needs a new function.
drop function if exists mt.api_key_lookup(text);
create function mt.api_key_lookup(p_hash text)
returns table (id uuid, restaurant_id uuid, environment text, scope text, revoked_at timestamptz)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
  select k.id, k.restaurant_id, k.environment, k.scope, k.revoked_at
  from public.api_keys k
  where k.hash = p_hash
$fn$;

revoke all on function mt.api_key_lookup(text) from public;
grant execute on function mt.api_key_lookup(text) to app_service;

create table if not exists public.print_pairings (
  id             uuid primary key default gen_random_uuid(),
  restaurant_id  uuid not null references public.restaurants(id) on delete cascade,
  code_hash      text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  code_challenge text not null check (char_length(code_challenge) = 43),
  device_name    text not null check (char_length(device_name) between 1 and 60),
  created_by     uuid references auth.users(id) on delete set null,
  created_at     timestamptz not null default now(),
  expires_at     timestamptz not null default now() + interval '5 minutes',
  used_at        timestamptz,
  constraint print_pairings_code_hash_key unique (code_hash)
);

create index if not exists print_pairings_restaurant_idx on public.print_pairings (restaurant_id, created_at);

select mt.apply_tenant_policies('print_pairings', 'admin', 'admin', null, 'admin');

-- Runs before any restaurant context exists: the code picks the restaurant. The
-- row lock of the update makes a code work once. No row: wrong, used, or expired.
create or replace function mt.redeem_print_pairing(
  p_code_hash text,
  p_code_challenge text,
  p_key_prefix text,
  p_key_hash text
)
returns table (restaurant_name text)
language plpgsql
volatile
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_pairing public.print_pairings%rowtype;
  v_key_id uuid;
begin
  update public.print_pairings p
     set used_at = pg_catalog.now()
   where p.code_hash = p_code_hash
     and p.code_challenge = p_code_challenge
     and p.used_at is null
     and p.expires_at > pg_catalog.now()
  returning p.* into v_pairing;
  if not found then
    return;
  end if;

  insert into public.api_keys (restaurant_id, name, prefix, hash, environment, scope, created_by)
  values (v_pairing.restaurant_id, v_pairing.device_name, p_key_prefix, p_key_hash, 'live', 'print', v_pairing.created_by)
  returning id into v_key_id;

  insert into public.restaurant_settings (restaurant_id, auto_print_orders)
  values (v_pairing.restaurant_id, true)
  on conflict (restaurant_id) do update set auto_print_orders = true;

  insert into public.audit_logs (restaurant_id, actor_type, actor_id, action, entity_type, entity_id, context)
  values (
    v_pairing.restaurant_id, 'user', v_pairing.created_by, 'api_key.create', 'api_keys', v_key_id,
    pg_catalog.jsonb_build_object('kind', 'api_key', 'scope', 'print', 'prefix', p_key_prefix, 'via', 'print_pairing')
  );

  return query select r.name from public.restaurants r where r.id = v_pairing.restaurant_id;
end
$fn$;

revoke all on function mt.redeem_print_pairing(text, text, text, text) from public;
grant execute on function mt.redeem_print_pairing(text, text, text, text) to app_service;
