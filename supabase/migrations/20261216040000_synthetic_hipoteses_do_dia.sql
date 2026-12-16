-- Hipóteses do dia da bateria sintética: conversas NOVAS criadas a cada rodada diária (por IA, ou à mão a partir de uma
-- falha real), avaliadas pela mesma régua dos cenários escritos à mão. As que acham erro viram teste fixo e voltam todo
-- dia. Nenhum texto de cliente é gravado aqui: só falas de teste, ligadas a contas sintéticas.
create table if not exists public.synthetic_hypotheses (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  source text not null default 'gerada' check (source in ('gerada', 'falha_real', 'variacao_de_falha')),
  origin text,
  rationale text,
  persona_id text not null,
  area text not null default 'hipotese',
  turns jsonb not null check (jsonb_typeof(turns) = 'array' and jsonb_array_length(turns) between 1 and 4),
  expect jsonb not null,
  fingerprint text not null unique,
  status text not null default 'nova' check (status in ('nova', 'fixa', 'passou', 'descartada')),
  runs integer not null default 0,
  infra_count integer not null default 0,
  last_verdict text,
  last_run_id uuid references public.synthetic_runs(id) on delete set null,
  last_tested_at timestamptz,
  failed_at timestamptz
);
create index if not exists synthetic_hypotheses_status_idx on public.synthetic_hypotheses (status, created_at);

alter table public.synthetic_hypotheses enable row level security;
drop policy if exists synthetic_hypotheses_admin_read on public.synthetic_hypotheses;
create policy synthetic_hypotheses_admin_read on public.synthetic_hypotheses for select to authenticated using (public.is_current_user_admin());
revoke all on public.synthetic_hypotheses from anon;
