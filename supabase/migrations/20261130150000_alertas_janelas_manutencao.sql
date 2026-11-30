-- Alertas de saúde das features sem alarme falso:
--  * janelas de manutenção conhecidas (publicação das funções, queda do provedor do WhatsApp) ficam fora
--    das métricas de latência/erro e de falha de entrega;
--  * latência só alerta com pelo menos 2 respostas reais lentas (com poucas conversas, uma só virava o p95).

CREATE TABLE IF NOT EXISTS public.ops_maintenance_windows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('deploy', 'outage')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ops_maintenance_windows ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS ops_maintenance_windows_started_idx ON public.ops_maintenance_windows (started_at DESC);

-- Janela aberta (publicação sem fim registrado) vale no máximo 30 min; margem de 2 min nas pontas.
CREATE OR REPLACE FUNCTION public.ops_in_maintenance(p_at timestamptz, p_kinds text[] DEFAULT ARRAY['deploy','outage'])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = 'public' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.ops_maintenance_windows w
     WHERE w.kind = ANY (p_kinds)
       AND p_at >= w.started_at - interval '2 minutes'
       AND p_at <= coalesce(w.ended_at, w.started_at + interval '30 minutes') + interval '2 minutes'
  );
$$;
REVOKE ALL ON FUNCTION public.ops_in_maintenance(timestamptz, text[]) FROM PUBLIC, anon, authenticated;

-- Marca de publicação (chamada pelo workflow de deploy com a chave de gestão).
CREATE OR REPLACE FUNCTION public.ops_mark_deploy(p_phase text, p_note text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = 'public' AS $$
BEGIN
  IF p_phase = 'start' THEN
    INSERT INTO public.ops_maintenance_windows (kind, started_at, note) VALUES ('deploy', now(), p_note);
  ELSIF p_phase = 'end' THEN
    UPDATE public.ops_maintenance_windows SET ended_at = now()
     WHERE id = (SELECT id FROM public.ops_maintenance_windows
                  WHERE kind = 'deploy' AND ended_at IS NULL AND started_at > now() - interval '2 hours'
                  ORDER BY started_at DESC LIMIT 1);
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.ops_mark_deploy(text, text) FROM PUBLIC, anon, authenticated;

-- Queda conhecida: servidor do WhatsApp (VPS antiga) fora do ar até a troca para o servidor novo.
INSERT INTO public.ops_maintenance_windows (kind, started_at, ended_at, note)
SELECT 'outage', '2026-11-28 01:21:00+00', '2026-11-30 10:35:00+00', 'Queda do servidor do WhatsApp (VPS antiga); religado no servidor novo em 30/11'
WHERE NOT EXISTS (SELECT 1 FROM public.ops_maintenance_windows WHERE kind = 'outage' AND started_at = '2026-11-28 01:21:00+00');

-- Publicação de 30/11 que deixou as respostas lentas (08:12–08:20 em São Paulo).
INSERT INTO public.ops_maintenance_windows (kind, started_at, ended_at, note)
SELECT 'deploy', '2026-11-30 11:10:00+00', '2026-11-30 11:21:00+00', 'Publicação do PR #512 (registro retroativo)'
WHERE NOT EXISTS (SELECT 1 FROM public.ops_maintenance_windows WHERE kind = 'deploy' AND started_at = '2026-11-30 11:10:00+00');

-- feature_health_snapshot: aplica as exclusões sem reescrever o resto da função.
DO $mig$
DECLARE d text; n text;
BEGIN
  d := pg_get_functiondef('public.feature_health_snapshot()'::regprocedure);
  n := d;
  n := replace(n, 'fb24 int;', 'fb24 int; slow24 int;');
  n := replace(n,
    E'count(*) filter (where fallback_attempts > 0)\n    into runs24, err24, p95, fb24',
    E'count(*) filter (where fallback_attempts > 0), count(*) filter (where latency_ms > 20000)\n    into runs24, err24, p95, fb24, slow24');
  n := replace(n,
    E'from public.v_real_agent_runs a where started_at > now() - interval ''24 hours'' and coalesce(channel, '''') <> ''simulator''\n     and not exists (select 1 from public.profiles p where p.id = a.user_id and (p.is_test or p.is_sandbox));\n  st := case when runs24 < 5',
    E'from public.v_real_agent_runs a where started_at > now() - interval ''24 hours'' and coalesce(channel, '''') <> ''simulator''\n     and not exists (select 1 from public.profiles p where p.id = a.user_id and (p.is_test or p.is_sandbox))\n     and not public.ops_in_maintenance(a.started_at);\n  st := case when runs24 < 5');
  n := replace(n,
    'when runs24 < 5 or p95 is null then ''nodata'' when p95 > 40000',
    'when runs24 < 5 or p95 is null then ''nodata'' when coalesce(slow24, 0) < 2 then ''ok'' when p95 > 40000');
  n := replace(n,
    E'from public.communication_deliveries where channel = ''whatsapp'' and created_at > now() - interval ''7 days'';',
    E'from public.communication_deliveries where channel = ''whatsapp'' and created_at > now() - interval ''7 days''\n       and not public.ops_in_maintenance(created_at, ARRAY[''outage'']);');
  IF n = d OR position('slow24' in n) = 0 OR position('ops_in_maintenance(a.started_at)' in n) = 0
     OR position('coalesce(slow24, 0) < 2' in n) = 0 OR position('ARRAY[''outage'']' in n) = 0 THEN
    RAISE EXCEPTION 'feature_health_snapshot: trechos esperados não encontrados; nada alterado';
  END IF;
  EXECUTE n;
END $mig$;
