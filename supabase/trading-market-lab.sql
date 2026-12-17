-- Additive, preserving the existing primary virtual account and RLS.
alter table public.trading_paper_session add column if not exists lab jsonb;
