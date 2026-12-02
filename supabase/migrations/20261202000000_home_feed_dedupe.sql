-- home_feed_dedupe.v1 (A5): o aviso que já está no card de prioridade da Home não vira também notificação no sino.
-- Medido em 45 dias: o card teve 12 "agi" e 18 "outra orientação"; as notificações de aviso no sino quase nunca abrem.
INSERT INTO public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
VALUES ('home_feed_dedupe_v1', false, 'Aviso já presente no card de prioridade da Home não vira notificação no sino', 0,
        ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[])
ON CONFLICT (flag_name) DO NOTHING;
