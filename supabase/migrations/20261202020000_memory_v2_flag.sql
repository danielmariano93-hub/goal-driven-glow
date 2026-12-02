-- memory_layers.v1 (C2/C3): perfil curto (≤ 600) em toda resposta + episódios só do assunto; porta única de gravação.
INSERT INTO public.agent_runtime_flags (flag_name, enabled, description, rollout_percent, pilot_user_ids)
VALUES ('memory_v2', false, 'Memória em camadas: perfil curto em toda resposta e episódios só quando o assunto bate', 0,
        ARRAY['088920ce-1f5e-47d5-9e07-e2e4a63f9214']::uuid[])
ON CONFLICT (flag_name) DO NOTHING;
