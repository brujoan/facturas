-- Deploy facturas-trading and apply trading-24h.sql before running this schedule.
-- No calls to the worker or exchange are made when the bot is paused.
select cron.schedule(
  'facturas-trading-paper-15s',
  '15 seconds',
  $job$
  select net.http_post(
    url := 'https://pmncifrxfmyhgognennw.supabase.co/functions/v1/facturas-trading',
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'x-trading-cron-time', t.stamp,
      'x-trading-cron-signature', encode(extensions.hmac(
        convert_to('trading-tick.' || t.stamp,'UTF8'),
        decode(a.token_hash,'hex'), 'sha256'), 'hex')
    ),
    body := '{"action":"tick"}'::jsonb,
    timeout_milliseconds := 12000
  )
  from public.trading_worker_auth a
  cross join lateral (select floor(extract(epoch from clock_timestamp())*1000)::bigint::text as stamp) t
  where a.id='default'
  and exists (select 1 from public.trading_paper_session where id='default' and running);
  $job$
);
-- Only prune this project's trading schedule history; never touch other scheduled tasks.
select cron.schedule(
 'facturas-trading-paper-history-cleanup',
 '11 3 * * *',
 $job$
 delete from cron.job_run_details
 where jobid in (select jobid from cron.job where jobname in ('facturas-trading-paper-15s','facturas-trading-paper-history-cleanup'))
 and end_time < now() - interval '2 days';
 $job$
);
