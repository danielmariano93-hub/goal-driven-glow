-- B2 — desfazer pelo id do que aparece em "O que o Nino fez" (nino_activity_feed).
-- Uma transação só, versão da entidade conferida, falha fechada (nunca desfaz pela metade).
--   category:<decision_id> → volta a categoria anterior. Sem anterior, fica "revisar até haver evidência nova": nesse
--                            estado os gatilhos de categorização NÃO reenfileiram, então o motor não reaplica o mesmo palpite.
--   action:<agent_action_id> → só `transaction.create` de um lançamento simples (sem parcela, transferência ou divisão),
--                            mesma regra do desfazer do chat; apagar aqui é o desfazer de um lançamento criado há < 24 h.
-- Demais tipos: not_reversible (mexem em dinheiro ou configuração).
CREATE OR REPLACE FUNCTION public.nino_undo_activity(_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_kind text := split_part(_id, ':', 1);
  v_ref uuid;
  d record;
  t record;
  a record;
  v_new_decision uuid;
BEGIN
  IF v_user IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'unauthenticated'); END IF;
  BEGIN
    v_ref := split_part(_id, ':', 2)::uuid;
  EXCEPTION WHEN others THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found');
  END;

  IF v_kind = 'category' THEN
    SELECT * INTO d FROM public.category_decisions
     WHERE id = v_ref AND user_id = v_user AND actor = 'engine' AND applied_at IS NOT NULL;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
    IF d.applied_at <= now() - interval '24 hours' THEN RETURN jsonb_build_object('ok', false, 'error', 'window_closed'); END IF;
    SELECT * INTO t FROM public.transactions WHERE id = d.transaction_id AND user_id = v_user FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'entity_changed'); END IF;
    IF t.category_decision_id IS DISTINCT FROM d.id THEN
      RETURN jsonb_build_object('ok', false, 'error', CASE
        WHEN EXISTS (SELECT 1 FROM public.category_decisions x
                      WHERE x.id = t.category_decision_id AND x.reason_code = 'user_undo' AND x.previous_category_id IS NOT DISTINCT FROM d.decided_category_id)
          THEN 'already_undone' ELSE 'entity_changed' END);
    END IF;

    INSERT INTO public.category_decisions
      (user_id, transaction_id, previous_category_id, decided_category_id, source, confidence, reason_code, reason,
       engine_version, action, mode, actor, applied_at)
    VALUES
      (v_user, t.id, d.decided_category_id, d.previous_category_id, 'user', 1, 'user_undo',
       'Desfeito pela pessoa em "O que o Nino fez"', d.engine_version,
       CASE WHEN d.previous_category_id IS NULL THEN 'leave_unresolved' ELSE 'auto_apply' END, 'live', 'user', now())
    RETURNING id INTO v_new_decision;

    IF d.previous_category_id IS NULL THEN
      UPDATE public.transactions
         SET category_id = NULL, category_source = NULL, category_confidence = NULL,
             category_reason = 'Categoria do Nino desfeita pela pessoa',
             category_review_status = 'needs_review_until_new_evidence',
             category_decision_id = v_new_decision, category_classified_at = now()
       WHERE id = t.id AND user_id = v_user;
    ELSE
      UPDATE public.transactions
         SET category_id = d.previous_category_id, category_source = 'user', category_confidence = 1,
             category_reason = 'Categoria anterior restaurada pela pessoa',
             category_review_status = 'resolved',
             category_decision_id = v_new_decision, category_classified_at = now()
       WHERE id = t.id AND user_id = v_user;
    END IF;
    RETURN jsonb_build_object('ok', true, 'undone', _id, 'restored_category_id', d.previous_category_id);
  END IF;

  IF v_kind = 'action' THEN
    SELECT * INTO a FROM public.agent_actions WHERE id = v_ref AND user_id = v_user FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
    IF a.status = 'undone' THEN RETURN jsonb_build_object('ok', false, 'error', 'already_undone'); END IF;
    IF a.status <> 'executed' THEN RETURN jsonb_build_object('ok', false, 'error', 'not_reversible'); END IF;
    IF a.undo_until IS NULL OR a.undo_until <= now() THEN RETURN jsonb_build_object('ok', false, 'error', 'window_closed'); END IF;
    IF a.action_kind <> 'transaction.create' THEN RETURN jsonb_build_object('ok', false, 'error', 'not_reversible'); END IF;

    SELECT * INTO t FROM public.transactions
     WHERE id = nullif(a.entity_ref->>'id', '')::uuid AND user_id = v_user FOR UPDATE;
    IF NOT FOUND THEN
      UPDATE public.agent_actions SET status = 'undone', undone_at = now(), updated_at = now() WHERE id = a.id;
      RETURN jsonb_build_object('ok', false, 'error', 'already_undone');
    END IF;
    IF t.purchase_group_id IS NOT NULL OR t.transfer_group_id IS NOT NULL OR t.shared_expense_id IS NOT NULL
       OR t.split_transaction_role IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'not_reversible');
    END IF;

    DELETE FROM public.transactions WHERE id = t.id AND user_id = v_user;
    UPDATE public.agent_actions SET status = 'undone', undone_at = now(), updated_at = now() WHERE id = a.id;
    -- Mesma regra do autonomyCatalog.applyOutcome("undone"): zera a sequência e volta a pedir confirmação.
    INSERT INTO public.autonomy_grants (user_id, action_kind, level, source, accept_streak, last_undo_at, updated_at)
    VALUES (v_user, a.action_kind, 'A1', 'earned', 0, now(), now())
    ON CONFLICT (user_id, action_kind) DO UPDATE
      SET accept_streak = 0,
          level = CASE WHEN public.autonomy_grants.level IN ('A2', 'A3') THEN 'A1' ELSE public.autonomy_grants.level END,
          last_undo_at = now(), updated_at = now();
    RETURN jsonb_build_object('ok', true, 'undone', _id);
  END IF;

  RETURN jsonb_build_object('ok', false, 'error', 'not_reversible');
END
$function$;

REVOKE ALL ON FUNCTION public.nino_undo_activity(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.nino_undo_activity(text) TO authenticated;
