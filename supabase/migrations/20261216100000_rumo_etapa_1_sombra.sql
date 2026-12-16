-- Motor Rumo (`rumo.v1`) — etapa 1: base e sombra.
--
-- Só cria tabelas NOVAS. Nenhum lançamento, meta ou mensagem é alterado: o Rumo
-- lê `transactions`, grava a própria leitura aqui e não envia nada a ninguém.
--   rumo_weekly_signals  sinais semanais por categoria (gasto, compras, lugares)
--   rumo_facts           mudanças sustentadas que o motor encontrou, com causa,
--                        efeito no mês e a data em que ele mesmo confere o acerto
--   rumo_runs            cada rodada (sombra, repetição do histórico, placar sintético do CI)
-- Chave: agent_runtime_flags.rumo_shadow_v1 (desligar = enabled false; nada mais muda).
-- Excluir a conta apaga tudo (on delete cascade).

create table if not exists public.rumo_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  kind text not null check (kind in ('shadow', 'replay', 'synthetic_eval')),
  engine_version text not null,
  as_of date not null,
  summary jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists rumo_runs_user_kind_idx on public.rumo_runs (user_id, kind, created_at desc);
alter table public.rumo_runs enable row level security;
drop policy if exists rumo_runs_owner_select on public.rumo_runs;
create policy rumo_runs_owner_select on public.rumo_runs
  for select to authenticated using (user_id = (select auth.uid()));

create table if not exists public.rumo_weekly_signals (
  user_id uuid not null references auth.users(id) on delete cascade,
  week_start date not null,
  series_key text not null,
  label text not null,
  scope text not null check (scope in ('category', 'total')),
  category_id uuid,
  spend numeric(14,2) not null default 0,
  tx_count integer not null default 0,
  merchants integer not null default 0,
  extraordinary numeric(14,2) not null default 0,
  eligible boolean not null default false,
  ineligible_reason text,
  engine_version text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, week_start, series_key)
);
alter table public.rumo_weekly_signals enable row level security;
drop policy if exists rumo_weekly_signals_owner_select on public.rumo_weekly_signals;
create policy rumo_weekly_signals_owner_select on public.rumo_weekly_signals
  for select to authenticated using (user_id = (select auth.uid()));

create table if not exists public.rumo_facts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  series_key text not null,
  label text not null,
  scope text not null check (scope in ('category', 'total')),
  category_id uuid,
  direction text not null check (direction in ('up', 'down')),
  split_week date not null,
  detected_week date not null,
  before_weekly numeric(14,2) not null,
  after_weekly numeric(14,2) not null,
  rel_change numeric(10,4),
  monthly_delta numeric(14,2) not null,
  next_12_months_delta numeric(14,2) not null,
  weeks_persisted integer not null,
  baseline_weeks integer not null,
  stat numeric(10,4) not null,
  driver text not null check (driver in ('gasto', 'frequencia', 'ticket')),
  p_value numeric(8,5) not null,
  uncategorized_share numeric(6,4) not null default 0,
  confidence integer not null check (confidence between 0 and 100),
  confirmed boolean not null default false,
  shown_eligible boolean not null default false,
  cause jsonb,
  verify_on date not null,
  verification jsonb,
  status text not null default 'open' check (status in ('open', 'held', 'reverted')),
  engine_version text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, series_key, direction, split_week)
);
create index if not exists rumo_facts_user_status_idx on public.rumo_facts (user_id, status, verify_on);
alter table public.rumo_facts enable row level security;
drop policy if exists rumo_facts_owner_select on public.rumo_facts;
create policy rumo_facts_owner_select on public.rumo_facts
  for select to authenticated using (user_id = (select auth.uid()));

-- Chave da sombra: só o dono do Nino e os usuários sintéticos.
insert into public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
select
  'rumo_shadow_v1',
  true,
  'Motor Rumo em sombra (etapa 1): sinais semanais, mudanças sustentadas e conferência. Não envia nada.',
  0,
  array(
    select distinct u from (
      select '088920ce-1f5e-47d5-9e07-e2e4a63f9214'::uuid as u
      union all
      select user_id from public.synthetic_users where user_id is not null
    ) x
  )
on conflict (flag_name) do nothing;

-- Segredo do cron, lido do vault na hora (nunca gravado em tabela).
create or replace function public.rumo_cron_secret()
returns text
language sql
stable
security definer
set search_path to 'public', 'vault'
as $function$
  select decrypted_secret
    from vault.decrypted_secrets
   where name in ('INTERNAL_CRON_SECRET','meunino_cron_secret','nocontrole_cron_secret')
   order by case name when 'INTERNAL_CRON_SECRET' then 0 when 'meunino_cron_secret' then 1 else 2 end,
            created_at desc
   limit 1;
$function$;
revoke all on function public.rumo_cron_secret() from public, anon, authenticated;
grant execute on function public.rumo_cron_secret() to service_role;

-- Rodada semanal (segunda 10h10 UTC = 7h10 BRT): uma chamada por pessoa da
-- chave, para cada uma caber no limite de CPU da edge function.
create or replace function public.rumo_shadow_tick()
returns integer
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  secret_value text := public.rumo_cron_secret();
  pilot uuid;
  sent integer := 0;
begin
  if nullif(secret_value, '') is null then
    raise exception 'cron_secret_missing';
  end if;
  if not exists (select 1 from public.agent_runtime_flags where flag_name = 'rumo_shadow_v1' and enabled) then
    return 0;
  end if;
  for pilot in
    select unnest(pilot_user_ids) from public.agent_runtime_flags where flag_name = 'rumo_shadow_v1'
  loop
    perform net.http_post(
      url := 'https://amjanjlvsatubxdreyep.supabase.co/functions/v1/rumo-tick',
      headers := jsonb_build_object('Content-Type','application/json','x-cron-secret', secret_value),
      body := jsonb_build_object('source','weekly_cron','user_id', pilot),
      timeout_milliseconds := 60000
    );
    sent := sent + 1;
  end loop;
  return sent;
end;
$function$;
revoke all on function public.rumo_shadow_tick() from public, anon, authenticated;
grant execute on function public.rumo_shadow_tick() to service_role;

-- Repetição do histórico de uma pessoa da chave, em trechos de 6 semanas.
create or replace function public.rumo_shadow_replay(p_user uuid, p_from date, p_to date)
returns integer
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  secret_value text := public.rumo_cron_secret();
  chunk_from date := p_from;
  chunk_to date;
  sent integer := 0;
begin
  if nullif(secret_value, '') is null then
    raise exception 'cron_secret_missing';
  end if;
  while chunk_from <= p_to loop
    chunk_to := least(chunk_from + 41, p_to);
    perform net.http_post(
      url := 'https://amjanjlvsatubxdreyep.supabase.co/functions/v1/rumo-tick',
      headers := jsonb_build_object('Content-Type','application/json','x-cron-secret', secret_value),
      body := jsonb_build_object('mode','replay','user_id', p_user, 'from', chunk_from, 'to', chunk_to),
      timeout_milliseconds := 60000
    );
    sent := sent + 1;
    chunk_from := chunk_to + 1;
  end loop;
  return sent;
end;
$function$;
revoke all on function public.rumo_shadow_replay(uuid, date, date) from public, anon, authenticated;
grant execute on function public.rumo_shadow_replay(uuid, date, date) to service_role;

do $do$
begin
  if exists (select 1 from cron.job where jobname = 'rumo-shadow-weekly') then
    perform cron.unschedule('rumo-shadow-weekly');
  end if;
  perform cron.schedule('rumo-shadow-weekly', '10 10 * * 1', 'select public.rumo_shadow_tick();');
end;
$do$;

notify pgrst, 'reload schema';
