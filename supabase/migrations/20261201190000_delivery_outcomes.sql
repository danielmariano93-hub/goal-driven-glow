-- delivery_outcome.v1 (PR A1): cada entrega proativa termina em UM resultado medido.
-- Fechado em lote diário pelo agent-proactive-tick (07h UTC); sem trigger e sem cron novo (E/S de disco).
ALTER TABLE public.communication_deliveries
  ADD COLUMN IF NOT EXISTS outcome text,
  ADD COLUMN IF NOT EXISTS outcome_at timestamptz;

DO $$ BEGIN
  ALTER TABLE public.communication_deliveries
    ADD CONSTRAINT communication_deliveries_outcome_check
    CHECK (outcome IS NULL OR outcome IN ('undone', 'acted', 'dismissed', 'engaged', 'ignored'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Fila do lote: só o que ainda não fechou.
CREATE INDEX IF NOT EXISTS communication_deliveries_outcome_open_idx
  ON public.communication_deliveries (delivered_at)
  WHERE outcome IS NULL AND delivered_at IS NOT NULL;

-- Leitura do aprendizado por pessoa.
CREATE INDEX IF NOT EXISTS communication_deliveries_user_outcome_idx
  ON public.communication_deliveries (user_id, outcome_at DESC)
  WHERE outcome IS NOT NULL;

-- Ligação entrega → ação do registro (A2) para o lote achar "agiu" e "desfez".
CREATE INDEX IF NOT EXISTS agent_actions_delivery_idx
  ON public.agent_actions ((evidence_ref->>'delivery_id'))
  WHERE evidence_ref ? 'delivery_id';

INSERT INTO public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
VALUES ('delivery_outcomes_v1', false, 'Resultado medido por entrega (agiu/interagiu/ignorou/dispensou/desfez) no aprendizado', 0,
        ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[])
ON CONFLICT (flag_name) DO NOTHING;
