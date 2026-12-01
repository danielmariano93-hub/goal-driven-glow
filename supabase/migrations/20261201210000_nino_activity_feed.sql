-- B1 — "O que o Nino fez": uma leitura única do que o Nino fez, sem escrita extra (E/S de disco).
-- Os motores de fundo já deixam rastro próprio; a visão junta tudo com o mesmo formato:
--   agent_actions       → confirmações do chat e ações vindas de avisos (A1/A2);
--   category_decisions  → categoria aplicada sozinha pelo motor (actor = engine, applied_at preenchido);
--   transactions        → aporte de folha (external_id 'payroll:') e aluguel previsto (external_id 'fixed_bill:', planned).
-- security_invoker: cada linha passa pelo RLS da tabela de origem (a pessoa só vê o que é dela).
CREATE OR REPLACE VIEW public.nino_activity_feed
WITH (security_invoker = true) AS
  SELECT 'action:' || a.id::text AS id,
         a.user_id,
         coalesce(a.executed_at, a.created_at) AS at,
         a.origin,
         a.action_kind,
         a.summary AS label,
         nullif(a.payload->>'amount', '')::numeric AS amount,
         a.status,
         a.entity_ref,
         (a.status = 'executed' AND a.undo_until IS NOT NULL AND a.undo_until > now()) AS can_undo,
         a.undo_until
    FROM public.agent_actions a
  UNION ALL
  SELECT 'category:' || d.id::text,
         d.user_id,
         d.applied_at,
         'background',
         'background.categorize',
         coalesce(t.description, 'Lançamento') || ' → ' || coalesce(c.name, 'categoria'),
         t.amount,
         CASE WHEN t.category_decision_id = d.id THEN 'executed' ELSE 'superseded' END,
         jsonb_build_object('table', 'transactions', 'id', d.transaction_id, 'category_decision_id', d.id,
                            'previous_category_id', d.previous_category_id, 'decided_category_id', d.decided_category_id),
         (t.category_decision_id = d.id AND d.applied_at > now() - interval '24 hours'),
         d.applied_at + interval '24 hours'
    FROM public.category_decisions d
    JOIN public.transactions t ON t.id = d.transaction_id
    LEFT JOIN public.categories c ON c.id = d.decided_category_id
   WHERE d.actor = 'engine' AND d.applied_at IS NOT NULL
  UNION ALL
  SELECT 'tx:' || t.id::text,
         t.user_id,
         t.created_at,
         'background',
         CASE WHEN t.external_id LIKE 'payroll:%' THEN 'background.payroll_contribution' ELSE 'background.fixed_bill_rent' END,
         t.description,
         t.amount,
         CASE WHEN t.status::text IN ('planned', 'confirmed') THEN 'executed' ELSE t.status::text END,
         jsonb_build_object('table', 'transactions', 'id', t.id, 'occurred_at', t.occurred_at),
         false,
         NULL::timestamptz
    FROM public.transactions t
   WHERE t.external_id IS NOT NULL
     AND (t.external_id LIKE 'payroll:%' OR (t.external_id LIKE 'fixed_bill:%' AND t.status::text = 'planned'));

REVOKE ALL ON public.nino_activity_feed FROM anon;
GRANT SELECT ON public.nino_activity_feed TO authenticated;
