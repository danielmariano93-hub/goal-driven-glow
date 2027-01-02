-- Etapa 0 do plano de arquitetura (02/01/2027): medir o que importa.
-- A rodada diária passa a repetir cada pergunta (repetições configuráveis, padrão 3): com IA, a mesma pergunta pode dar
-- respostas diferentes, e um acerto de sorte virava "corrigido". O worker conta `sample` como PERGUNTAS, então 40
-- perguntas x 3 repetições = 120 conversas; o teto de custo sobe para caber. Aprovado pelo Daniel em 02/01 (custo
-- estimado de ~US$ 0,70 para ~US$ 2 por dia). Voltar ao que era: update synthetic_settings set reps = 1.
alter table public.synthetic_settings add column if not exists reps int not null default 1 check (reps between 1 and 3);

update public.synthetic_settings set reps = 3, token_cap = greatest(token_cap, 2600000) where id = 1;

create or replace function public.synthetic_tick()
returns bigint language plpgsql security definer set search_path to 'public', 'extensions', 'vault' as $$
declare s record; secret_value text; request_id bigint; v_cfg jsonb;
begin
  select * into s from public.synthetic_settings where id = 1;
  if s.enabled and public.synthetic_schedule_due(now(), s.last_enqueued_at, s.schedule_kind, s.every_hours, s.schedule_dow, s.schedule_hour)
     and not exists (select 1 from public.synthetic_jobs where status in ('queued', 'running')) then
    if s.schedule_kind = 'daily' then
      v_cfg := jsonb_build_object('personas', '[]'::jsonb, 'only', '[]'::jsonb, 'styles', 'all', 'reps', greatest(1, least(3, coalesce(s.reps, 1))), 'llm', false,
        'strategy', 'coverage', 'sample', s.sample_size, 'seed', floor(random() * 2147483647)::int, 'token_cap', s.token_cap,
        'report', s.report_whatsapp, 'report_quiet', true,
        'ref', to_char((now() at time zone 'America/Sao_Paulo')::date, 'YYYY-MM-DD'));
      insert into public.synthetic_jobs (source, label, config) values ('schedule', 'Rodada diária', v_cfg);
    elsif s.schedule_kind = 'weekly' then
      v_cfg := jsonb_build_object('personas', '[]'::jsonb, 'only', '[]'::jsonb, 'styles', 'all', 'reps', 1, 'llm', false,
        'random', true, 'sample', s.sample_size, 'seed', floor(random() * 2147483647)::int, 'token_cap', s.token_cap, 'report', s.report_whatsapp,
        'ref', to_char((now() at time zone 'America/Sao_Paulo')::date, 'YYYY-MM-DD'));
      insert into public.synthetic_jobs (source, label, config) values ('schedule', 'Rodada semanal', v_cfg);
    else
      v_cfg := jsonb_build_object('personas', '[]'::jsonb, 'only', '[]'::jsonb, 'styles', 'rotate', 'reps', 1, 'llm', false, 'report', s.report_whatsapp,
        'ref', to_char((now() at time zone 'America/Sao_Paulo')::date, 'YYYY-MM-DD'));
      insert into public.synthetic_jobs (source, label, config) values ('schedule', 'Rodada automática', v_cfg);
    end if;
    update public.synthetic_settings set last_enqueued_at = now() where id = 1;
  end if;
  if not exists (select 1 from public.synthetic_jobs where status in ('queued', 'running')) then return null; end if;
  select decrypted_secret into secret_value from vault.decrypted_secrets
   where name in ('INTERNAL_CRON_SECRET', 'meunino_cron_secret', 'nocontrole_cron_secret')
   order by case name when 'INTERNAL_CRON_SECRET' then 0 when 'meunino_cron_secret' then 1 else 2 end, created_at desc limit 1;
  if nullif(secret_value, '') is null then return null; end if;
  select net.http_post(
    url := 'https://amjanjlvsatubxdreyep.supabase.co/functions/v1/nino-synthetic',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', secret_value, 'x-internal-secret', secret_value),
    body := jsonb_build_object('action', 'tick'), timeout_milliseconds := 10000
  ) into request_id;
  return request_id;
end $$;
revoke all on function public.synthetic_tick() from public, anon, authenticated;
