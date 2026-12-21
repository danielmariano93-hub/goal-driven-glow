-- Semente dos usuários sintéticos ganha o que a persona "salário antecipado" precisa (caso real de 21/12: o salário de
-- 27/12 caiu em 18/12 por TED, marcado como Salário): `movement_kind` por lançamento (como numa importação de extrato)
-- e o perfil de renda (`user_financial_settings`: valor, frequência e dia). Só toca contas sandbox (mesma trava).
--   spec: { ...anterior, transactions:[{...anterior, movement_kind?}],
--           income_settings:{approximate_monthly_income,income_frequency,income_day} }
create or replace function public.synthetic_seed(p_persona text, p_spec jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'auth'
as $function$
declare
  v_uid uuid;
  v_email text := 'sintetico-' || lower(regexp_replace(p_persona, '[^a-zA-Z0-9]+', '-', 'g')) || '@sintetico.nino.test';
  v_acc jsonb;
  v_tx jsonb;
  v_d jsonb;
  v_g jsonb;
  v_h jsonb;
  v_sg jsonb;
  v_inv jsonb;
  v_be jsonb;
  v_wallet_id uuid;
  v_acc_ids jsonb := '{}'::jsonb;
  v_acc_id uuid;
  v_cat_id uuid;
  v_ctype text;
  n_tx int := 0;
  n_acc int := 0;
  n_ben int := 0;
begin
  if p_persona is null or p_persona !~ '^[a-z0-9_]{2,40}$' then raise exception 'persona_invalid'; end if;

  select user_id into v_uid from public.synthetic_users where persona_id = p_persona;
  if v_uid is null then
    v_uid := gen_random_uuid();
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                            raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    values ('00000000-0000-0000-0000-000000000000', v_uid, 'authenticated', 'authenticated', v_email, '',
            now(), '{"provider":"email","providers":["email"]}'::jsonb,
            jsonb_build_object('display_name', coalesce(p_spec->>'display_name', p_persona)), now(), now());
    insert into public.synthetic_users (persona_id, user_id) values (p_persona, v_uid);
  end if;

  update public.profiles
     set is_test = true, is_sandbox = true,
         display_name = coalesce(p_spec->>'display_name', display_name),
         onboarding_completed_at = coalesce(onboarding_completed_at, now())
   where id = v_uid;

  if not exists (select 1 from public.profiles where id = v_uid and is_sandbox and is_test) then
    raise exception 'not_a_sandbox_user';
  end if;
  delete from public.transactions where user_id = v_uid;
  delete from public.goal_contributions where user_id = v_uid;
  delete from public.goals where user_id = v_uid;
  delete from public.debts where user_id = v_uid;
  delete from public.pending_confirmations where user_id = v_uid;
  delete from public.conversation_messages where user_id = v_uid;
  delete from public.conversations where user_id = v_uid;
  delete from public.agent_memory where user_id = v_uid;
  delete from public.hb_habits where user_id = v_uid;
  delete from public.category_spending_goals where user_id = v_uid;
  delete from public.category_spending_goal_cycles where user_id = v_uid;
  delete from public.spending_goal_adjustments where user_id = v_uid;
  delete from public.investments where user_id = v_uid;
  delete from public.accounts where user_id = v_uid;
  delete from public.benefit_entries where user_id = v_uid;
  delete from public.benefit_wallets where user_id = v_uid;
  delete from public.benefit_wallet_access where user_id = v_uid;

  for v_acc in select * from jsonb_array_elements(coalesce(p_spec->'accounts', '[]'::jsonb)) loop
    insert into public.accounts (user_id, name, type, institution, opening_balance)
    values (v_uid, v_acc->>'name', coalesce(v_acc->>'type', 'checking')::public.account_type,
            v_acc->>'institution', coalesce((v_acc->>'opening_balance')::numeric, 0))
    returning id into v_acc_id;
    v_acc_ids := v_acc_ids || jsonb_build_object(v_acc->>'name', v_acc_id);
    n_acc := n_acc + 1;
  end loop;

  for v_tx in select * from jsonb_array_elements(coalesce(p_spec->'transactions', '[]'::jsonb)) loop
    v_ctype := v_tx->>'type';
    select id into v_cat_id from public.categories
     where user_id is null and name = v_tx->>'category' and type::text = v_ctype limit 1;
    if v_cat_id is null then raise exception 'category_unknown:%', v_tx->>'category'; end if;
    insert into public.transactions (user_id, account_id, category_id, type, status, amount, occurred_at,
                                     description, payment_method, origin, movement_kind)
    values (v_uid, nullif(v_acc_ids->>(v_tx->>'account'), '')::uuid, v_cat_id, v_ctype::public.transaction_type,
            coalesce(v_tx->>'status', 'confirmed')::public.transaction_status,
            (v_tx->>'amount')::numeric, (v_tx->>'date')::date, v_tx->>'description', 'account', 'manual',
            coalesce(nullif(v_tx->>'movement_kind', ''), 'transaction'));
    n_tx := n_tx + 1;
  end loop;

  for v_d in select * from jsonb_array_elements(coalesce(p_spec->'debts', '[]'::jsonb)) loop
    insert into public.debts (user_id, name, creditor, original_amount, outstanding_balance, installment_amount,
                              installments_total, installments_paid, due_day, interest_rate_pct,
                              contract_total_amount, principal_amount, status)
    values (v_uid, v_d->>'name', v_d->>'creditor', (v_d->>'original_amount')::numeric,
            (v_d->>'outstanding_balance')::numeric, (v_d->>'installment_amount')::numeric,
            (v_d->>'installments_total')::int, coalesce((v_d->>'installments_paid')::int, 0),
            (v_d->>'due_day')::smallint, (v_d->>'interest_rate_pct')::numeric,
            (v_d->>'original_amount')::numeric, (v_d->>'original_amount')::numeric, 'active');
  end loop;

  for v_g in select * from jsonb_array_elements(coalesce(p_spec->'goals', '[]'::jsonb)) loop
    insert into public.goals (user_id, name, target_amount, target_date, kind, status)
    values (v_uid, v_g->>'name', (v_g->>'target_amount')::numeric, (v_g->>'target_date')::date,
            coalesce(v_g->>'kind', 'savings'), 'active');
  end loop;

  for v_h in select * from jsonb_array_elements(coalesce(p_spec->'habits', '[]'::jsonb)) loop
    insert into public.hb_habits (user_id, title, kind, area, weekly_target, started_on, status)
    values (v_uid, v_h->>'title', v_h->>'kind', coalesce(v_h->>'area', 'other'),
            (v_h->>'weekly_target')::smallint, coalesce((v_h->>'started_on')::date, current_date), 'active');
  end loop;

  for v_sg in select * from jsonb_array_elements(coalesce(p_spec->'spending_goals', '[]'::jsonb)) loop
    select id into v_cat_id from public.categories
     where user_id is null and name = v_sg->>'category' and type::text = 'expense' limit 1;
    if v_cat_id is null then raise exception 'category_unknown:%', v_sg->>'category'; end if;
    insert into public.category_spending_goals (user_id, category_id, mode, fixed_limit, baseline_kind, baseline_value,
                                                computed_limit, frequency, period_type, start_date, status)
    values (v_uid, v_cat_id, 'fixed_limit', (v_sg->>'limit')::numeric, 'custom', (v_sg->>'baseline')::numeric,
            (v_sg->>'limit')::numeric, 'monthly', 'monthly_recurring', (v_sg->>'start_date')::date, 'active');
  end loop;

  for v_inv in select * from jsonb_array_elements(coalesce(p_spec->'investments', '[]'::jsonb)) loop
    insert into public.investments (user_id, name, category, institution, invested_amount, current_value)
    values (v_uid, v_inv->>'name', coalesce(v_inv->>'category', 'Outros'), v_inv->>'institution',
            coalesce((v_inv->>'invested_amount')::numeric, 0), coalesce((v_inv->>'invested_amount')::numeric, 0));
  end loop;

  if jsonb_typeof(p_spec->'income_settings') = 'object' then
    insert into public.user_financial_settings (user_id, approximate_monthly_income, income_frequency, income_day)
    values (v_uid, (p_spec#>>'{income_settings,approximate_monthly_income}')::numeric,
            p_spec#>>'{income_settings,income_frequency}', (p_spec#>>'{income_settings,income_day}')::int)
    on conflict (user_id) do update
       set approximate_monthly_income = excluded.approximate_monthly_income,
           income_frequency = excluded.income_frequency, income_day = excluded.income_day, updated_at = now();
  end if;

  if jsonb_typeof(p_spec->'benefit') = 'object' then
    insert into public.benefit_wallet_access (user_id, note) values (v_uid, 'usuário sintético')
      on conflict (user_id) do nothing;
    insert into public.benefit_wallets (user_id, name, kind, monthly_credit, credit_day, carries_over, active)
    values (v_uid, coalesce(p_spec#>>'{benefit,wallet,name}', 'Ticket Alimentação'),
            coalesce(p_spec#>>'{benefit,wallet,kind}', 'food'),
            (p_spec#>>'{benefit,wallet,monthly_credit}')::numeric,
            (p_spec#>>'{benefit,wallet,credit_day}')::smallint,
            coalesce((p_spec#>>'{benefit,wallet,carries_over}')::boolean, true), true)
    returning id into v_wallet_id;
    for v_be in select * from jsonb_array_elements(coalesce(p_spec#>'{benefit,entries}', '[]'::jsonb)) loop
      insert into public.benefit_entries (wallet_id, user_id, kind, amount, occurred_on, merchant, source, reference_on)
      values (v_wallet_id, v_uid, v_be->>'kind', (v_be->>'amount')::numeric, (v_be->>'occurred_on')::date,
              v_be->>'merchant', 'manual', nullif(v_be->>'reference_on', '')::date);
      n_ben := n_ben + 1;
    end loop;
  end if;

  update public.synthetic_users
     set spec_hash = md5(p_spec::text), reference_date = nullif(p_spec->>'reference_date', '')::date, seeded_at = now()
   where persona_id = p_persona;

  return jsonb_build_object('user_id', v_uid, 'accounts', n_acc, 'transactions', n_tx, 'benefit_entries', n_ben);
end $function$;

revoke all on function public.synthetic_seed(text, jsonb) from public, anon, authenticated;
grant execute on function public.synthetic_seed(text, jsonb) to service_role;
