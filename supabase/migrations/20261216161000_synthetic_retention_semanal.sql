-- Limpeza semanal só das contas de teste (synthetic_users). Guarda os últimos 14 dias, que a bateria usa
-- para comparar falhas; os veredictos (synthetic_results) não são tocados. Clientes reais nunca entram aqui.
CREATE OR REPLACE FUNCTION public.synthetic_retention_tick(p_batch integer DEFAULT 5000)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_lc int; v_ar int; v_om int;
BEGIN
  WITH d AS (DELETE FROM public.ledger_corrections WHERE id IN (
      SELECT lc.id FROM public.ledger_corrections lc JOIN public.synthetic_users su ON su.user_id = lc.user_id LIMIT p_batch) RETURNING 1)
  SELECT count(*) INTO v_lc FROM d;
  WITH d AS (DELETE FROM public.agent_runs WHERE id IN (
      SELECT ar.id FROM public.agent_runs ar JOIN public.synthetic_users su ON su.user_id = ar.user_id
      WHERE ar.started_at < now() - interval '14 days' LIMIT p_batch) RETURNING 1)
  SELECT count(*) INTO v_ar FROM d;
  WITH d AS (DELETE FROM public.outbound_messages WHERE id IN (
      SELECT om.id FROM public.outbound_messages om JOIN public.synthetic_users su ON su.user_id = om.user_id
      WHERE om.created_at < now() - interval '14 days' LIMIT p_batch) RETURNING 1)
  SELECT count(*) INTO v_om FROM d;
  RETURN jsonb_build_object('ledger_corrections', v_lc, 'agent_runs', v_ar, 'outbound_messages', v_om);
END
$function$;
REVOKE ALL ON FUNCTION public.synthetic_retention_tick(integer) FROM PUBLIC, anon, authenticated;

-- Domingo 05h20 UTC (02h20 BRT), antes da rodada diária da bateria.
SELECT cron.schedule('synthetic_retention_weekly', '20 5 * * 0', $$select public.synthetic_retention_tick(5000)$$);
