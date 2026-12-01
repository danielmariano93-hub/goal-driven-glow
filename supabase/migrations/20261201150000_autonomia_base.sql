-- Frente E1 (contrato de autonomia) + higiene. Documento: docs/nino-autonomia-refinamento.md.

-- 1) Registro único do que o Nino fez (chat, proativo e motores de fundo), com desfazer.
CREATE TABLE IF NOT EXISTS public.agent_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  action_kind text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('user_request', 'proactive', 'background')),
  level text NOT NULL CHECK (level IN ('A0', 'A1', 'A2', 'A3')),
  status text NOT NULL CHECK (status IN ('proposed', 'awaiting_confirmation', 'executed', 'undone', 'rejected', 'expired', 'failed')),
  summary text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  result_snapshot jsonb,
  undo_payload jsonb,
  entity_ref jsonb,
  idempotency_key text NOT NULL,
  pending_confirmation_id uuid,
  evidence_ref jsonb,
  undo_until timestamptz,
  executed_at timestamptz,
  undone_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_actions_idempotency_uq ON public.agent_actions (user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS agent_actions_user_created_idx ON public.agent_actions (user_id, created_at DESC);
ALTER TABLE public.agent_actions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_actions_select_own ON public.agent_actions;
CREATE POLICY agent_actions_select_own ON public.agent_actions FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));
REVOKE INSERT, UPDATE, DELETE ON public.agent_actions FROM anon, authenticated;

-- 2) Concessões de autonomia por pessoa e tipo de ação (sobem só com o "sim"; caem com um desfazer).
CREATE TABLE IF NOT EXISTS public.autonomy_grants (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  action_kind text NOT NULL,
  level text NOT NULL DEFAULT 'A1' CHECK (level IN ('A0', 'A1', 'A2', 'A3')),
  source text NOT NULL DEFAULT 'earned' CHECK (source IN ('user', 'earned')),
  accept_streak integer NOT NULL DEFAULT 0,
  last_undo_at timestamptz,
  upgrade_suggested_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, action_kind)
);
ALTER TABLE public.autonomy_grants ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS autonomy_grants_select_own ON public.autonomy_grants;
CREATE POLICY autonomy_grants_select_own ON public.autonomy_grants FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));
REVOKE INSERT, UPDATE, DELETE ON public.autonomy_grants FROM anon, authenticated;

-- 3) Higiene: confirmação vencida não fica "pending" para sempre (havia 18 presas).
CREATE OR REPLACE FUNCTION public.expire_stale_pending_confirmations()
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  WITH upd AS (
    UPDATE public.pending_confirmations SET status = 'expired'
     WHERE status = 'pending' AND expires_at < now() - interval '1 hour'
     RETURNING 1
  )
  SELECT count(*)::int FROM upd;
$function$;
REVOKE ALL ON FUNCTION public.expire_stale_pending_confirmations() FROM PUBLIC, anon, authenticated;

-- Retenção do registro de ações: 180 dias (dado pessoal, LGPD) e varredura diária das confirmações.
CREATE OR REPLACE FUNCTION public.autonomy_housekeeping_tick()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_expired int; v_purged int;
BEGIN
  v_expired := public.expire_stale_pending_confirmations();
  DELETE FROM public.agent_actions WHERE created_at < now() - interval '180 days';
  GET DIAGNOSTICS v_purged = ROW_COUNT;
  RETURN jsonb_build_object('expired_confirmations', v_expired, 'purged_actions', v_purged);
END
$function$;
REVOKE ALL ON FUNCTION public.autonomy_housekeeping_tick() FROM PUBLIC, anon, authenticated;

DO $$ BEGIN PERFORM cron.unschedule('autonomy-housekeeping-daily'); EXCEPTION WHEN others THEN NULL; END $$;
SELECT cron.schedule('autonomy-housekeeping-daily', '43 4 * * *', $cron$SELECT public.autonomy_housekeeping_tick()$cron$);

-- 4) Flags (desligadas; piloto = conta dona, ligado manualmente depois do deploy).
INSERT INTO public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
VALUES
  ('comm_pyramid_v1', false, 'Pirâmide P0..P3 sobre os pilares de comunicação', 0, ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[]),
  ('emotional_checkin_event_v1', false, 'Check-in emocional por acontecimento + reflexão semanal', 0, ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[]),
  ('autonomy_v1', false, 'Ações A2 (executar com desfazer)', 0, ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[])
ON CONFLICT (flag_name) DO NOTHING;

-- 5) Check-in emocional por acontecimento e reflexão semanal (catálogo copia o do lembrete diário; só muda a origem).
INSERT INTO public.communication_catalog
  (kind, label, family, description, base_priority, allowed_channels, default_channels, cooldown_hours, content_mode, active,
   max_per_day, sensitivity, stale_policy, fallback_policy, min_utility_score, default_window_hours, dismiss_cooldown_days,
   whatsapp_min_confidence, not_useful_cooldown_days, requires_manual_approval, min_severity_for_whatsapp,
   same_pattern_cooldown_days, whatsapp_min_absolute_impact, escalation_channels)
SELECT k.kind, k.label, c.family, k.description, c.base_priority, c.allowed_channels, c.default_channels, c.cooldown_hours,
       c.content_mode, true, c.max_per_day, c.sensitivity, c.stale_policy, c.fallback_policy, c.min_utility_score,
       k.window_hours, c.dismiss_cooldown_days, c.whatsapp_min_confidence, c.not_useful_cooldown_days,
       c.requires_manual_approval, c.min_severity_for_whatsapp, c.same_pattern_cooldown_days,
       c.whatsapp_min_absolute_impact, c.escalation_channels
  FROM public.communication_catalog c
 CROSS JOIN (VALUES
   ('emotional_checkin_event', 'Check-in emocional após compra fora do padrão',
    'Pergunta como a pessoa estava logo depois de uma compra ajustável acima do seu padrão; o registro fica ligado ao lançamento.', 6),
   ('emotional_checkin_weekly', 'Reflexão emocional semanal',
    'Uma pergunta curta por semana, no domingo, quando não houve nenhum check-in nos últimos 7 dias.', 14)
 ) AS k(kind, label, description, window_hours)
 WHERE c.kind = 'emotional_checkin_due'
ON CONFLICT (kind) DO UPDATE SET label = EXCLUDED.label, description = EXCLUDED.description, active = true;

INSERT INTO public.communication_templates (kind, channel, title_template, body_template, active, version)
VALUES
  ('emotional_checkin_event', 'app', 'Como você estava nessa compra?',
   'Registrar como você se sentia agora ajuda o Nino a entender o que pesa nas suas decisões, sem julgamento.', true, 1),
  ('emotional_checkin_event', 'whatsapp', 'Rapidinho sobre essa compra',
   'Como você estava se sentindo quando fez essa compra? Uma palavra já ajuda.', true, 1),
  ('emotional_checkin_weekly', 'app', 'Como foi a sua semana com o dinheiro?',
   'Uma palavra sobre a semana ajuda o Nino a ler o seu momento com mais cuidado.', true, 1),
  ('emotional_checkin_weekly', 'whatsapp', 'Fechando a semana',
   'Como você se sentiu com o dinheiro nesta semana? Uma palavra já ajuda.', true, 1)
ON CONFLICT (kind, channel, version) DO UPDATE SET title_template = EXCLUDED.title_template, body_template = EXCLUDED.body_template, active = true;
