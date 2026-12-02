-- investment_contribution.v1: aporte em investimento pela conversa, SEMPRE com confirmação ("sim").
-- Mesmo lançamento que o aporte da folha já gera (generate_payroll_contributions): despesa confirmada,
-- movement_kind = investment_application, ligada ao investimento (investment_id). O gatilho
-- tf_transactions_investment_link aplica na posição e grava investment_movements — nada novo de contabilidade.
-- Idempotente por external_id = 'nino-confirmation:<id>'.
CREATE OR REPLACE FUNCTION public.agent_execute_investment_contribution_v1(p_confirmation_id uuid, p_source_message_id uuid DEFAULT NULL::uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c public.pending_confirmations;
  p jsonb;
  v_amount numeric;
  v_inv record;
  v_account uuid;
  v_accounts int;
  v_cat uuid;
  v_date date;
  v_ext text;
  v_tx uuid;
  r jsonb;
BEGIN
  SELECT * INTO c FROM public.pending_confirmations WHERE id = p_confirmation_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
  IF c.kind <> 'investment_contribution' THEN RETURN jsonb_build_object('ok', false, 'error', 'wrong_confirmation_kind'); END IF;
  IF c.status = 'confirmed' AND c.result_snapshot IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true, 'result', c.result_snapshot);
  END IF;
  IF c.status = 'cancelled' THEN RETURN jsonb_build_object('ok', false, 'error', 'cancelled'); END IF;
  IF c.status = 'expired' OR c.expires_at < now() THEN
    UPDATE public.pending_confirmations SET status = 'expired' WHERE id = c.id AND status = 'pending';
    RETURN jsonb_build_object('ok', false, 'error', 'expired');
  END IF;

  p := coalesce(c.payload, '{}'::jsonb);
  v_amount := nullif(p->>'amount', '')::numeric;
  IF v_amount IS NULL OR v_amount <= 0 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_amount'); END IF;

  SELECT id, name INTO v_inv FROM public.investments
   WHERE id = nullif(p->>'investment_id', '')::uuid AND user_id = c.user_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'investment_not_owned'); END IF;

  v_account := nullif(p->>'account_id', '')::uuid;
  IF v_account IS NOT NULL THEN
    PERFORM 1 FROM public.accounts WHERE id = v_account AND user_id = c.user_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'account_not_owned'); END IF;
  ELSE
    SELECT count(*), (array_agg(id))[1] INTO v_accounts, v_account FROM public.accounts WHERE user_id = c.user_id;
    IF v_accounts <> 1 THEN RETURN jsonb_build_object('ok', false, 'error', 'account_required'); END IF;
  END IF;

  v_date := coalesce(nullif(p->>'occurred_at', '')::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date);
  v_ext := 'nino-confirmation:' || c.id::text;

  SELECT id INTO v_tx FROM public.transactions WHERE user_id = c.user_id AND external_id = v_ext;
  IF v_tx IS NULL THEN
    SELECT id INTO v_cat FROM public.categories
     WHERE type = 'expense' AND archived_at IS NULL AND (user_id = c.user_id OR user_id IS NULL)
       AND lower(name) = 'aplicações'
     ORDER BY (user_id IS NULL) LIMIT 1;
    INSERT INTO public.transactions
      (user_id, type, status, amount, occurred_at, origin, payment_method, movement_kind,
       account_id, category_id, description, notes, external_id, investment_id)
    VALUES
      (c.user_id, 'expense', 'confirmed', v_amount, v_date, 'agent', 'account', 'investment_application',
       v_account, v_cat, 'Aporte ' || v_inv.name, nullif(p->>'note', ''), v_ext, v_inv.id)
    RETURNING id INTO v_tx;
  END IF;

  r := jsonb_build_object('kind', 'investment_contribution', 'transaction_id', v_tx, 'investment_id', v_inv.id,
                          'investment_name', v_inv.name, 'amount', v_amount, 'account_id', v_account, 'occurred_at', v_date);
  UPDATE public.pending_confirmations
     SET status = 'confirmed', executed_at = now(), result_snapshot = r, confirmed_from_message_id = p_source_message_id
   WHERE id = c.id;
  RETURN jsonb_build_object('ok', true, 'idempotent', false, 'result', r);
END
$function$;

REVOKE ALL ON FUNCTION public.agent_execute_investment_contribution_v1(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_execute_investment_contribution_v1(uuid, uuid) TO service_role;

INSERT INTO public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
VALUES ('investment_contribution_v1', false, 'Aporte em investimento pela conversa (sempre com confirmação)', 0,
        ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[])
ON CONFLICT (flag_name) DO NOTHING;
