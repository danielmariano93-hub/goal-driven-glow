-- proposed_action.v1 (PR A2): o aviso carrega uma ação pronta; a confirmação guarda { suggestion_id, channel } e o
-- registro de ações (agent_actions.evidence_ref) liga o "sim" à entrega, sem aproximação de horário.
CREATE INDEX IF NOT EXISTS agent_actions_suggestion_idx
  ON public.agent_actions ((evidence_ref->>'suggestion_id'))
  WHERE evidence_ref ? 'suggestion_id';

INSERT INTO public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
VALUES ('proactive_actions_v1', false, 'Aviso com ação pronta (responder "sim" executa pelo caminho único de confirmação)', 0,
        ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[])
ON CONFLICT (flag_name) DO NOTHING;
