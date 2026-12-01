-- charge_events.v1 (A3): cobrança duplicada que acabou de entrar, com ação pronta ("responda sim que eu excluo").
-- Calibrada nos dados reais: em 120 dias teria disparado 2 vezes, as 2 duplicatas de verdade, sem alarme falso.
-- Copia a política de `duplicate_expense` (que só ia para o app, onde 0 de 139 avisos foram lidos em 30 dias) e libera
-- o WhatsApp: é P0 na pirâmide (sai mesmo com o limite do dia atingido).
INSERT INTO public.communication_catalog
  (kind, label, family, description, base_priority, allowed_channels, default_channels, cooldown_hours, content_mode, active,
   max_per_day, sensitivity, stale_policy, fallback_policy, min_utility_score, default_window_hours, dismiss_cooldown_days,
   whatsapp_min_confidence, not_useful_cooldown_days, requires_manual_approval, min_severity_for_whatsapp,
   same_pattern_cooldown_days, whatsapp_min_absolute_impact, escalation_channels)
SELECT 'duplicate_charge', 'Cobrança duplicada', c.family,
       'O mesmo gasto chegou por dois caminhos (ex.: registrado na conversa e importado do extrato). Pergunta antes de excluir.',
       c.base_priority, ARRAY['app', 'whatsapp']::text[], ARRAY['whatsapp', 'app']::text[], 1, c.content_mode, true,
       3, c.sensitivity, c.stale_policy, c.fallback_policy, c.min_utility_score, 24, c.dismiss_cooldown_days,
       0.7, c.not_useful_cooldown_days, false, 'attention', 0, 0, c.escalation_channels
  FROM public.communication_catalog c
 WHERE c.kind = 'duplicate_expense'
ON CONFLICT (kind) DO UPDATE SET allowed_channels = EXCLUDED.allowed_channels, default_channels = EXCLUDED.default_channels,
  min_severity_for_whatsapp = EXCLUDED.min_severity_for_whatsapp, active = true;

INSERT INTO public.communication_templates (kind, channel, title_template, body_template, active, version)
VALUES
  ('duplicate_charge', 'app', '{{title}}', '{{body}}', true, 1),
  ('duplicate_charge', 'whatsapp', '{{title}}', '{{body}}', true, 1)
ON CONFLICT (kind, channel, version) DO UPDATE SET title_template = EXCLUDED.title_template, body_template = EXCLUDED.body_template, active = true;

INSERT INTO public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
VALUES ('proactive_events_v1', false, 'Gatilhos por acontecimento (cobrança duplicada com ação pronta)', 0,
        ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[])
ON CONFLICT (flag_name) DO NOTHING;
