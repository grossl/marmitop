-- 0034_job_claim.sql
--
-- mt.claim_job: claim one pgmq message by id (ADR-045, 05.data-model.md
-- "Claiming one job"). A kick runs the job it just enqueued; the drain reads
-- with pgmq.read. The claim succeeds only when the message is visible now, so
-- a message held by a drain or another kick, or one already archived, gives
-- no row. Under read committed, two claims on the same row serialize on the
-- row lock and the second re-checks `vt`, so at most one wins.
-- Forward-only (NFR-062).

create or replace function mt.claim_job(p_queue text, p_msg_id bigint, p_vt integer)
returns table (msg_id bigint, read_ct integer, enqueued_at timestamptz, vt timestamptz, message jsonb)
language plpgsql
security invoker
set search_path = ''
as $fn$
begin
  if p_queue is null or p_queue !~ '^mt_[a-z_]+$' or pg_catalog.to_regclass('pgmq.q_' || p_queue) is null then
    raise exception 'unknown queue' using errcode = 'invalid_parameter_value';
  end if;
  if p_vt is null or p_vt < 1 then
    raise exception 'visibility timeout must be positive' using errcode = 'invalid_parameter_value';
  end if;
  return query execute pg_catalog.format(
    'update pgmq.%I q
        set vt = pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => $2),
            read_ct = q.read_ct + 1
      where q.msg_id = $1 and q.vt <= pg_catalog.clock_timestamp()
      returning q.msg_id, q.read_ct, q.enqueued_at, q.vt, q.message',
    'q_' || p_queue)
  using p_msg_id, p_vt;
end
$fn$;

revoke all on function mt.claim_job(text, bigint, integer) from public;
grant execute on function mt.claim_job(text, bigint, integer) to app_service;
