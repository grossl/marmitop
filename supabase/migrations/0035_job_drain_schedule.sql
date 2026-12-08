-- 0035_job_drain_schedule.sql
--
-- The pg_cron backstop of ADR-045: every 10 seconds, POST the api's
-- /internal/jobs/drain through pg_net (05.data-model.md "Job drain schedule").
-- Forward-only (NFR-062).
--
-- Configuration lives in Supabase Vault, set per environment by the operator
-- (11.operations.md "Job drain"):
--   mt_job_drain_url    full URL, e.g. https://api.example.com/internal/jobs/drain
--   mt_internal_secret  the api's MT_INTERNAL_SECRET
-- With either one missing, or without pg_net or Vault (the integration-test
-- database), the call does nothing and returns null.
--
-- pg_net keeps its responses for pg_net.ttl (6 hours by default) and trims
-- them itself, so no trim job is added.

do $do$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    begin
      create extension if not exists pg_net;
    exception
      when others then
        raise warning 'could not create the pg_net extension (%): mt.call_job_drain will do nothing', sqlerrm;
    end;
  end if;
end
$do$;

-- Runs as its owner (the migration role), which can read Vault and call pg_net.
-- Executable by no application role: only pg_cron calls it.
create or replace function mt.call_job_drain()
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_url text;
  v_secret text;
begin
  if pg_catalog.to_regclass('vault.decrypted_secrets') is null or pg_catalog.to_regnamespace('net') is null then
    return null;
  end if;
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1' into v_url using 'mt_job_drain_url';
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1' into v_secret using 'mt_internal_secret';
  if v_url is null or v_url = '' or v_secret is null or v_secret = '' then
    return null;
  end if;
  return net.http_post(
    url := v_url,
    body := '{}'::jsonb,
    headers := pg_catalog.jsonb_build_object('Content-Type', 'application/json', 'X-Mt-Internal-Secret', v_secret),
    timeout_milliseconds := 5000
  );
end
$fn$;

revoke all on function mt.call_job_drain() from public;

do $do$
begin
  if not exists (select 1 from information_schema.schemata where schema_name = 'cron') then
    raise notice 'pg_cron not installed: skipping mt_job_drain (expected on the integration-test database)';
    return;
  end if;
  perform cron.schedule('mt_job_drain', '10 seconds', 'select mt.call_job_drain()');
exception
  when insufficient_privilege then
    raise warning 'could not schedule mt_job_drain (%): schedule it by hand per 11.operations.md', sqlerrm;
end
$do$;
