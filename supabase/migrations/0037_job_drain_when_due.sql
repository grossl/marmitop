-- 0037_job_drain_when_due.sql
--
-- ADR-047: mt.call_job_drain() calls the api only when a job is due. The api
-- runs on Vercel, where each call is a function invocation, so an idle
-- database must send nothing. A message that a running job holds is not
-- visible (`vt` is in the future), so it does not count as due.
-- Replaces the function of 0035; the `mt_job_drain` schedule stays.
-- Forward-only (NFR-062).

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
  if not (
       exists (select 1 from pgmq.q_mt_outbound_messages where vt <= clock_timestamp())
    or exists (select 1 from pgmq.q_mt_ai_turns where vt <= clock_timestamp())
    or exists (select 1 from pgmq.q_mt_webhook_deliveries where vt <= clock_timestamp())
    or exists (select 1 from pgmq.q_mt_invoice_jobs where vt <= clock_timestamp())
    or exists (select 1 from pgmq.q_mt_sync where vt <= clock_timestamp())
  ) then
    return null;
  end if;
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
