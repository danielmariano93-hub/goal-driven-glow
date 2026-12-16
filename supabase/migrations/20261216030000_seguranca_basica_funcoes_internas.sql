-- Segurança básica (roteiro de 16/12/2026, etapa "Agora").
--
-- 1) Quatro funções internas de gatilho (trigger) com SECURITY DEFINER estavam liberadas para qualquer
--    pessoa sem login chamar pela API (/rest/v1/rpc/...). Elas só servem como gatilho de tabela e o gatilho
--    continua disparando sem essa permissão; tirar a permissão fecha a porta sem mudar nada no app.
--    Ficam liberadas de propósito as que atendem páginas públicas: landing_plans_public, plan_interest_track,
--    plan_waitlist_join e resolve_short_link.
-- 2) fh_row (monta uma linha do painel de saúde) ganha search_path fixo, como as demais funções.
--
-- Para desfazer: GRANT EXECUTE ON FUNCTION public.<nome>() TO PUBLIC, anon, authenticated;
--                ALTER FUNCTION public.fh_row(...) RESET search_path;

revoke execute on function public.guard_donation_goal_link() from public, anon, authenticated;
revoke execute on function public.nino_diag_evidence_dedupe_guard() from public, anon, authenticated;
revoke execute on function public.tg_fixed_bills_rent_from_pref() from public, anon, authenticated;
revoke execute on function public.tg_fixed_bills_rent_from_tx() from public, anon, authenticated;

alter function public.fh_row(text, text, text, text, text, text, text, text, text, text)
  set search_path = public, pg_catalog;
