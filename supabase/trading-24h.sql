-- Independent paper-trading ledger. No existing invoice or personal-finance tables are altered.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create table if not exists public.trading_paper_session (
  id text primary key check (id = 'default'),
  generation uuid not null default gen_random_uuid(),
  revision bigint not null default 0,
  running boolean not null default false,
  settings jsonb not null,
  paper jsonb not null,
  quote jsonb,
  signal jsonb,
  last_tick_ms bigint,
  last_success_ms bigint,
  last_error text,
  tick_count bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.trading_paper_session enable row level security;
revoke all on table public.trading_paper_session from public, anon, authenticated;
grant select, update on table public.trading_paper_session to service_role;

create table if not exists public.trading_worker_auth (
  id text primary key check (id = 'default'),
  token_hash text not null check (length(token_hash) = 64)
);
alter table public.trading_worker_auth enable row level security;
revoke all on table public.trading_worker_auth from public, anon, authenticated;
grant select on table public.trading_worker_auth to service_role;

insert into public.trading_paper_session(id,settings,paper)
values (
  'default',
  '{"pair":"BTC/EUR","capital":100,"orderSize":20,"feePct":0.8,"slippagePct":0.05,"historicalSpreadPct":0.1,"horizon":5,"threshold":60,"stopLossPct":2.5,"takeProfitPct":2,"maxLossPct":5}'::jsonb,
  '{"cash":100,"position":null,"trades":[],"equity":[],"lastCandle":0,"halt":null,"initial":100,"peak":100,"worstDrawdown":0,"totalFees":0,"closedCount":0,"wins":0,"realized":0}'::jsonb
) on conflict (id) do nothing;

-- Token is generated inside the database and never placed in source code or returned to the caller.
do $$
declare token text;
begin
  if not exists (select 1 from public.trading_worker_auth where id='default') then
    token := encode(extensions.gen_random_bytes(32),'hex');
    perform vault.create_secret(token, 'facturas-trading-cron-v1', 'Internal token for the paper-trading worker');
    insert into public.trading_worker_auth(id,token_hash)
    values ('default', encode(extensions.digest(token,'sha256'),'hex'));
  end if;
end $$;
