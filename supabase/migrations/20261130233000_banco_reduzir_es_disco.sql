-- Reduz E/S de disco do banco (aviso do Supabase "esgotando orçamento de E/S de disco", 30/11/2026).
--
-- Diagnóstico medido:
-- 1) Arquivos temporários: ~11 GB/dia. Cada leitura de pg_stat_statements (monitor do Supabase, painel, diagnóstico)
--    ordena ~5 mil entradas acumuladas desde setembro e transborda o work_mem (2 MB): ~4 MB gravados por leitura.
--    Zerar a tabela de estatísticas e mantê-la pequena com uma limpeza semanal resolve.
-- 2) documents-cleanup chamava a Edge Function a cada 2 min (720 chamadas/dia, cada uma grava fila do pg_net,
--    resposta e histórico do cron) mesmo sem nenhum documento em andamento. A frequência de 2 min é necessária só
--    para o vigia de documentos em leitura (retomar fragmentos de PDFs grandes); sem trabalho ativo, uma chamada por
--    hora basta para expirar arquivos e documentos vencidos.
-- 3) proactive_decisions (76 mil linhas) era lida inteira a cada checagem de saúde (5 min) e na retenção diária:
--    não havia índice por created_at.

-- 1) Estatísticas de consultas: zera agora e toda semana (domingo 04:41 UTC).
DO $$
BEGIN
  PERFORM extensions.pg_stat_statements_reset();
EXCEPTION WHEN others THEN
  RAISE NOTICE 'pg_stat_statements_reset indisponível: %', SQLERRM;
END $$;

DO $$
BEGIN
  PERFORM cron.unschedule('pg-stat-statements-reset-weekly');
EXCEPTION WHEN others THEN NULL;
END $$;
SELECT cron.schedule(
  'pg-stat-statements-reset-weekly',
  '41 4 * * 0',
  $cron$SELECT extensions.pg_stat_statements_reset()$cron$
);

-- 2) documents-cleanup: só chama a função quando há documento em leitura; senão, uma vez por hora.
CREATE OR REPLACE FUNCTION public.documents_cleanup_tick()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'vault'
AS $function$
declare secret_value text; request_id bigint; active boolean;
begin
  select exists (
           select 1 from public.document_imports
            where status in ('uploaded', 'processing', 'partial')
         )
      or exists (
           select 1 from public.document_fragments where status = 'processing'
         )
    into active;
  -- Sem trabalho ativo: só a rodada do início de cada hora (minutos 0-1) faz a limpeza de vencidos.
  if not active and extract(minute from now()) >= 2 then
    return null;
  end if;

  select decrypted_secret into secret_value
  from vault.decrypted_secrets
  where name in ('INTERNAL_CRON_SECRET','meunino_cron_secret','nocontrole_cron_secret')
  order by case name when 'INTERNAL_CRON_SECRET' then 0 when 'meunino_cron_secret' then 1 else 2 end, created_at desc
  limit 1;
  if nullif(secret_value,'') is null then
    insert into public.job_heartbeats(job_key,last_run_at,last_ok,last_error_code,processed,failed)
    values('documents-cleanup',now(),false,'cron_secret_missing',0,1)
    on conflict (job_key) do update set last_run_at=excluded.last_run_at,last_ok=false,last_error_code=excluded.last_error_code,failed=public.job_heartbeats.failed+1,updated_at=now();
    return null;
  end if;
  select net.http_post(
    url := 'https://amjanjlvsatubxdreyep.supabase.co/functions/v1/documents-cleanup',
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',secret_value,'x-internal-secret',secret_value),
    body := jsonb_build_object('source','pg_cron')
  ) into request_id;
  return request_id;
end;
$function$;
REVOKE ALL ON FUNCTION public.documents_cleanup_tick() FROM PUBLIC, anon, authenticated;

-- 3) Índice por data em proactive_decisions (checagem de saúde a cada 5 min e retenção diária).
CREATE INDEX IF NOT EXISTS proactive_decisions_created_at_idx ON public.proactive_decisions (created_at);
