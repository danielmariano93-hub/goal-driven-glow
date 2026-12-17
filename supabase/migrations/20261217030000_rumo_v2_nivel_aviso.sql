-- Rumo v2: nível do aviso ("confirmada", "possivel", "candidata") e marca de dado
-- incompleto (fatura do cartão ainda não importada). Só colunas novas, com padrão:
-- nada existente muda e a v1 continua lendo a tabela normalmente.
alter table public.rumo_facts
  add column if not exists tier text not null default 'candidata'
    check (tier in ('confirmada', 'possivel', 'candidata')),
  add column if not exists data_gap boolean not null default false;

update public.rumo_facts set tier = 'confirmada' where shown_eligible and tier = 'candidata';
