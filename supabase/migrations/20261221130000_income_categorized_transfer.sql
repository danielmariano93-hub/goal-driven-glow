-- Entrada por Pix/TED com categoria de RENDA conta como renda (`income_classification.v1`), espelho de
-- `pix_consumption.v2` para o lado das entradas.
--
-- Contexto (21/12): o salário de dezembro chegou pelo extrato como "Salário ITAU UNIBANCO S.A." com
-- `movement_kind = external_transfer_in`. A pessoa marcou a categoria Salário, mas o gatilho de promoção só tratava
-- despesas, então a linha continuou transferência neutra e ficou fora da renda do mês (e do que o Nino responde).
--
-- O que muda:
--  1. `category_is_earned_income`: categoria de entrada que é renda de verdade (salário, renda extra, férias/bônus,
--     presente, aluguel recebido...). Fora: empréstimo, divisão de rolê/reembolso, estorno, fatura, resgate/aplicação,
--     rendimento de investimento e transferência (entram no caixa, mas não são renda).
--  2. A promoção passa a valer para entrada: `external_transfer_in` com categoria de renda vira `transaction`; se a
--     categoria deixar de ser renda, volta a ser transferência neutra. Mesma regra, mesmos gatilhos.
--
-- Linhas antigas não são tocadas aqui. Ajuste dos lançamentos do dono só com o sim dele (à parte).
create or replace function public.category_is_earned_income(p_category_id uuid)
returns boolean
language sql
stable
set search_path to 'public'
as $$
  select coalesce((
    select c.type::text = 'income'
       and (coalesce(c.name, '') || ' ' || coalesce(c.slug, ''))
           !~* '(aplica[cç]|investiment|poupan|d[ií]vida|empr[eé]stimo|financiament|divis[aã]o|reembols|fatura|transfer[eê]ncia|estorn|resgat)'
      from public.categories c
     where c.id = p_category_id
  ), false)
$$;

create or replace function public.tf_promote_categorized_transfer()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_from text;
  v_counts boolean;
begin
  if new.type = 'expense' then
    v_from := 'external_transfer_out';
    v_counts := new.category_id is not null and public.category_is_consumption(new.category_id);
  elsif new.type = 'income' then
    v_from := 'external_transfer_in';
    v_counts := new.category_id is not null and public.category_is_earned_income(new.category_id);
  else
    return new;
  end if;

  if v_counts then
    -- Promove no INSERT já categorizado ou quando a categoria MUDA.
    if new.movement_kind = v_from
       and (tg_op = 'INSERT' or new.category_id is distinct from old.category_id) then
      new.movement_kind := 'transaction';
      new.promoted_from_transfer := true;
    end if;
  elsif tg_op = 'UPDATE'
        and new.promoted_from_transfer
        and new.movement_kind = 'transaction'
        and new.category_id is distinct from old.category_id then
    -- A categoria deixou de valer (ou foi limpa): volta a ser transferência neutra.
    new.movement_kind := v_from;
    new.promoted_from_transfer := false;
  end if;
  return new;
end;
$$;

comment on column public.transactions.promoted_from_transfer is
  'true = nasceu como transferência externa e foi promovida a gasto (categoria de consumo, pix_consumption.v2) ou a renda (categoria de renda, income_classification.v1).';
