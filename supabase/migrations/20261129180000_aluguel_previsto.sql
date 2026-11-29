-- Aluguel previsto: um lançamento PLANEJADO por mês para a moradia (conta fixa), com o valor esperado
-- (o confirmado pelo usuário; senão a média dos 3 últimos meses). Planejado não entra em consumo nem saldo.
-- Quando o aluguel real é lançado (>= 50% do esperado, mesma categoria, mesmo mês), o previsto vira
-- `superseded` apontando para o real — nunca é apagado. Se o real sair (estorno de categoria, exclusão),
-- o previsto volta a planejado. Marcador: external_id = 'fixed_bill:<categoria>:<AAAA-MM>'.

CREATE OR REPLACE FUNCTION public.fixed_bills_sync_rent(p_user_id uuid, p_month date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_month date := date_trunc('month', p_month)::date;
  v_end date := (date_trunc('month', p_month) + interval '1 month - 1 day')::date;
  v_cur date := date_trunc('month', (now() AT TIME ZONE 'America/Sao_Paulo'))::date;
  cat record;
  v_key text;
  v_confirmed numeric;
  v_estimate numeric;
  v_expected numeric;
  v_day int;
  v_account uuid;
  v_real record;
  v_plan record;
BEGIN
  FOR cat IN
    SELECT DISTINCT c.id, c.name
      FROM public.transactions t
      JOIN public.categories c ON c.id = t.category_id
     WHERE t.user_id = p_user_id
       AND lower(btrim(c.name)) IN ('moradia', 'aluguel')
       AND t.type = 'expense'
       AND t.occurred_at >= (v_month - interval '6 months')
       AND t.occurred_at <= v_end
  LOOP
    v_key := 'fixed_bill:' || cat.id::text || ':' || to_char(v_month, 'YYYY-MM');
    SELECT * INTO v_plan FROM public.transactions
     WHERE user_id = p_user_id AND external_id = v_key
     ORDER BY created_at LIMIT 1;

    -- Usuário tirou a categoria das contas fixas: o previsto ainda planejado sai de cena (sem apagar).
    IF EXISTS (SELECT 1 FROM public.fixed_bill_preferences p
                WHERE p.user_id = p_user_id AND p.category_id = cat.id AND p.mode = 'exclude') THEN
      IF v_plan.id IS NOT NULL AND v_plan.status = 'planned' THEN
        UPDATE public.transactions
           SET status = 'superseded', supersede_reason = 'fixed_bill_removed', superseded_at = now()
         WHERE id = v_plan.id;
      END IF;
      CONTINUE;
    END IF;

    SELECT amount INTO v_confirmed FROM public.fixed_bill_confirmations
     WHERE user_id = p_user_id AND category_id = cat.id AND month = v_month;

    -- Média dos 3 últimos meses com lançamento (só confirmados, nos 6 meses anteriores).
    SELECT round(avg(s), 2) INTO v_estimate FROM (
      SELECT sum(t.amount) s
        FROM public.transactions t
       WHERE t.user_id = p_user_id AND t.category_id = cat.id AND t.type = 'expense' AND t.status = 'confirmed'
         AND t.occurred_at >= (v_month - interval '6 months') AND t.occurred_at < v_month
       GROUP BY date_trunc('month', t.occurred_at)
      HAVING sum(t.amount) > 0
       ORDER BY date_trunc('month', t.occurred_at) DESC
       LIMIT 3) x;
    v_expected := coalesce(v_confirmed, v_estimate);

    -- Aluguel real do mês: o maior lançamento confirmado da categoria, se cobrir ao menos metade do esperado.
    SELECT t.id, t.amount INTO v_real FROM public.transactions t
     WHERE t.user_id = p_user_id AND t.category_id = cat.id AND t.type = 'expense' AND t.status = 'confirmed'
       AND t.occurred_at BETWEEN v_month AND v_end
       AND coalesce(t.external_id, '') NOT LIKE 'fixed_bill:%'
     ORDER BY t.amount DESC LIMIT 1;

    IF v_real.id IS NOT NULL AND (v_expected IS NULL OR v_real.amount >= v_expected * 0.5) THEN
      IF v_plan.id IS NOT NULL AND v_plan.status = 'planned' THEN
        UPDATE public.transactions
           SET status = 'superseded', superseded_by = v_real.id, supersede_reason = 'fixed_bill_realized', superseded_at = now()
         WHERE id = v_plan.id;
      END IF;
      CONTINUE;
    END IF;

    IF v_expected IS NULL OR v_expected <= 0 THEN CONTINUE; END IF;

    IF v_plan.id IS NOT NULL THEN
      IF v_plan.status = 'planned' AND v_plan.amount <> v_expected THEN
        UPDATE public.transactions SET amount = v_expected WHERE id = v_plan.id;
      ELSIF v_plan.status = 'superseded' AND v_plan.supersede_reason IN ('fixed_bill_realized', 'fixed_bill_removed') THEN
        -- O real saiu (ou a categoria voltou a ser fixa): o previsto volta.
        UPDATE public.transactions
           SET status = 'planned', amount = v_expected, superseded_by = NULL, supersede_reason = NULL, superseded_at = NULL
         WHERE id = v_plan.id;
      END IF;
      CONTINUE;
    END IF;

    -- Só cria previsto do mês corrente em diante (não reescreve meses passados).
    IF v_month < v_cur THEN CONTINUE; END IF;

    SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY d))::int INTO v_day FROM (
      SELECT DISTINCT ON (date_trunc('month', t.occurred_at)) extract(day FROM t.occurred_at) d
        FROM public.transactions t
       WHERE t.user_id = p_user_id AND t.category_id = cat.id AND t.type = 'expense' AND t.status = 'confirmed'
         AND t.occurred_at >= (v_month - interval '6 months') AND t.occurred_at < v_month
       ORDER BY date_trunc('month', t.occurred_at), t.amount DESC) x;
    v_day := least(coalesce(v_day, extract(day FROM v_end)::int), extract(day FROM v_end)::int);

    SELECT t.account_id INTO v_account FROM public.transactions t
     WHERE t.user_id = p_user_id AND t.category_id = cat.id AND t.type = 'expense' AND t.status = 'confirmed'
       AND t.account_id IS NOT NULL
     ORDER BY t.occurred_at DESC, t.amount DESC LIMIT 1;
    IF v_account IS NULL THEN CONTINUE; END IF;

    INSERT INTO public.transactions (user_id, type, status, amount, occurred_at, description, category_id, account_id,
                                     payment_method, origin, movement_kind, external_id, notes)
    VALUES (p_user_id, 'expense', 'planned', v_expected, v_month + (v_day - 1), 'Aluguel (previsto)', cat.id, v_account,
            'account', 'manual', 'transaction', v_key,
            'Previsto pelo Nino (conta fixa). Quando o aluguel real for lançado, este previsto é substituído.');
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.fixed_bills_sync_rent(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fixed_bills_sync_rent(uuid, date) TO service_role;

-- Lançamento de moradia confirmado/alterado: reavalia o previsto do mês (antes e depois da mudança).
CREATE OR REPLACE FUNCTION public.tg_fixed_bills_rent_from_tx()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  -- O usuário mudou o valor do próprio previsto: vale como valor confirmado do mês.
  IF TG_OP = 'UPDATE' AND coalesce(NEW.external_id, '') LIKE 'fixed_bill:%' AND NEW.status = 'planned'
     AND OLD.status = 'planned' AND NEW.amount IS DISTINCT FROM OLD.amount AND NEW.amount > 0 AND NEW.category_id IS NOT NULL THEN
    INSERT INTO public.fixed_bill_confirmations (user_id, category_id, month, amount, confirmed_at)
    VALUES (NEW.user_id, NEW.category_id, date_trunc('month', NEW.occurred_at)::date, NEW.amount, now())
    ON CONFLICT (user_id, category_id, month) DO UPDATE SET amount = EXCLUDED.amount, confirmed_at = now();
    RETURN NULL;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND coalesce(NEW.external_id, '') NOT LIKE 'fixed_bill:%' AND NEW.type = 'expense'
     AND EXISTS (SELECT 1 FROM public.categories c WHERE c.id = NEW.category_id AND lower(btrim(c.name)) IN ('moradia', 'aluguel')) THEN
    PERFORM public.fixed_bills_sync_rent(NEW.user_id, NEW.occurred_at);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND coalesce(OLD.external_id, '') NOT LIKE 'fixed_bill:%' AND OLD.type = 'expense'
     AND EXISTS (SELECT 1 FROM public.categories c WHERE c.id = OLD.category_id AND lower(btrim(c.name)) IN ('moradia', 'aluguel')) THEN
    PERFORM public.fixed_bills_sync_rent(OLD.user_id, OLD.occurred_at);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_fixed_bills_rent_from_tx ON public.transactions;
CREATE TRIGGER trg_fixed_bills_rent_from_tx
  AFTER INSERT OR DELETE OR UPDATE OF status, amount, category_id, occurred_at, type ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.tg_fixed_bills_rent_from_tx();

-- Valor confirmado ou escolha "é / não é conta fixa": reavalia o previsto.
CREATE OR REPLACE FUNCTION public.tg_fixed_bills_rent_from_pref()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE r record;
BEGIN
  r := coalesce(NEW, OLD);
  IF TG_TABLE_NAME = 'fixed_bill_confirmations' THEN
    PERFORM public.fixed_bills_sync_rent(r.user_id, r.month);
  ELSE
    PERFORM public.fixed_bills_sync_rent(r.user_id, (now() AT TIME ZONE 'America/Sao_Paulo')::date);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_fixed_bills_rent_conf ON public.fixed_bill_confirmations;
CREATE TRIGGER trg_fixed_bills_rent_conf AFTER INSERT OR UPDATE OR DELETE ON public.fixed_bill_confirmations
  FOR EACH ROW EXECUTE FUNCTION public.tg_fixed_bills_rent_from_pref();
DROP TRIGGER IF EXISTS trg_fixed_bills_rent_pref ON public.fixed_bill_preferences;
CREATE TRIGGER trg_fixed_bills_rent_pref AFTER INSERT OR UPDATE OR DELETE ON public.fixed_bill_preferences
  FOR EACH ROW EXECUTE FUNCTION public.tg_fixed_bills_rent_from_pref();

-- Todo dia 1 (e diariamente, idempotente): cria o previsto do mês para quem tem moradia nos últimos 6 meses.
CREATE OR REPLACE FUNCTION public.fixed_bills_sync_rent_all()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE u uuid; n int := 0; v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  FOR u IN
    SELECT DISTINCT t.user_id FROM public.transactions t
      JOIN public.categories c ON c.id = t.category_id
     WHERE lower(btrim(c.name)) IN ('moradia', 'aluguel') AND t.type = 'expense' AND t.status = 'confirmed'
       AND t.occurred_at >= v_today - 190
  LOOP
    PERFORM public.fixed_bills_sync_rent(u, v_today);
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;
REVOKE ALL ON FUNCTION public.fixed_bills_sync_rent_all() FROM PUBLIC, anon, authenticated;

SELECT cron.unschedule('fixed-bills-rent-daily') WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'fixed-bills-rent-daily');
SELECT cron.schedule('fixed-bills-rent-daily', '25 3 * * *', $$SELECT public.fixed_bills_sync_rent_all()$$);
