-- Fase 5 (contratos de operação).
--
-- 1) Remove `split_create` (v1): sem nenhuma chamada (app, Edge Functions, outras funções do banco e histórico de
--    consultas) desde a `split_create_v4`, e a única função do banco que usa pgcrypto (`gen_random_bytes`) sem
--    `extensions` no search_path: se fosse chamada, falharia como o painel do WhatsApp falhou (#511).
--    v2 e v3 continuam: a v4 chama a v3, que chama a v2, e o Nino chama a v3.
DROP FUNCTION IF EXISTS public.split_create(text, numeric, date, date, public.split_mode, boolean, boolean, text, jsonb, numeric);

-- 2) Contrato verificável a cada publicação: funções que chamam pgcrypto sem o schema `extensions` no search_path
--    (nem qualificado como `extensions.`). Vazio = ok. Lido pelo workflow de deploy pela Management API.
CREATE OR REPLACE FUNCTION public.ops_pgcrypto_search_path_violations()
RETURNS TABLE (function_name text, search_path text)
LANGUAGE sql
STABLE
SET search_path TO 'pg_catalog'
AS $function$
  SELECT p.proname::text,
         coalesce(array_to_string(p.proconfig, ','), '')
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.prosrc ~* '(^|[^.a-z_])(gen_random_bytes|digest|crypt|gen_salt|hmac|pgp_sym_encrypt|pgp_sym_decrypt|armor|dearmor)\s*\('
     AND coalesce(array_to_string(p.proconfig, ','), '') !~* 'extensions'
   ORDER BY 1;
$function$;
REVOKE ALL ON FUNCTION public.ops_pgcrypto_search_path_violations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_pgcrypto_search_path_violations() TO service_role;
