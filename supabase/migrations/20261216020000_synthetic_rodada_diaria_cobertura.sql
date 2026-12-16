-- Testes sintéticos: rodada DIÁRIA por cobertura, no lugar da semanal sorteada.
-- Por quê (16/12/2026): uma pergunta real ("próximo passo para a meta de lazer") respondeu sobre outra meta e nenhum teste
-- pegou. A semanal sorteava 120 conversas entre ~4 mil combinações, então assuntos inteiros ficavam a semana sem teste, e
-- um erro publicado na quarta só aparecia na terça seguinte.
-- Agora: todo dia às 3h (Brasília), 40 conversas que passam por todos os assuntos antes de repetir um, começando pelos que
-- falharam e pelos testados há mais tempo (a ordem é calculada no worker). Com ~130 cenários, a bateria inteira roda a
-- cada 3 a 4 dias, cada vez com outro perfil e outro jeito de escrever. O relatório no WhatsApp só vai quando há algo a
-- olhar (resposta errada, falha interna, acerto abaixo de 90% ou algo que clientes usam e a bateria não cobre).
-- Vazão: 40 conversas × ~14 mil tokens ≈ 560 mil tokens em ~12 min, sob o regulador de 120 mil tokens por minuto
-- (a rodada de 15/12 chegou a 129 mil/min sem nenhum bloqueio do provedor).
-- Nada é apagado: a semanal e a de intervalo continuam disponíveis no painel.

alter table public.synthetic_settings drop constraint if exists synthetic_settings_schedule_kind_check;
alter table public.synthetic_settings add constraint synthetic_settings_schedule_kind_check
  check (schedule_kind in ('weekly', 'interval', 'daily'));

-- A rodada automática venceu? Diária: já passou o último "hoje às H" (em Brasília) e ainda não rodou depois dele.
create or replace function public.synthetic_schedule_due(p_now timestamptz, p_last timestamptz, p_kind text, p_every_hours int, p_dow int, p_hour int)
returns boolean language sql stable set search_path = public as $$
  select case
    when p_kind = 'interval' then p_last is null or p_last <= p_now - make_interval(hours => greatest(1, p_every_hours))
    when p_kind = 'daily' then (
      select p_last is null or p_last < (s.slot_local at time zone 'America/Sao_Paulo')
      from (
        select case when x.slot_local > x.ln then x.slot_local - interval '1 day' else x.slot_local end as slot_local
        from (
          select (p_now at time zone 'America/Sao_Paulo') as ln,
                 date_trunc('day', p_now at time zone 'America/Sao_Paulo') + p_hour * interval '1 hour' as slot_local
        ) x
      ) s
    )
    else (
      select p_last is null or p_last < (s.slot_local at time zone 'America/Sao_Paulo')
      from (
        select case when x.slot_local > x.ln then x.slot_local - interval '7 days' else x.slot_local end as slot_local
        from (
          select (p_now at time zone 'America/Sao_Paulo') as ln,
                 date_trunc('day', p_now at time zone 'America/Sao_Paulo') + p_hour * interval '1 hour'
                   - (((extract(dow from (p_now at time zone 'America/Sao_Paulo'))::int - p_dow + 7) % 7) * interval '1 day') as slot_local
        ) x
      ) s
    )
  end;
$$;
revoke all on function public.synthetic_schedule_due(timestamptz, timestamptz, text, int, int, int) from public, anon, authenticated;

create or replace function public.synthetic_tick()
returns bigint language plpgsql security definer set search_path to 'public', 'extensions', 'vault' as $$
declare s record; secret_value text; request_id bigint; v_cfg jsonb;
begin
  select * into s from public.synthetic_settings where id = 1;
  if s.enabled and public.synthetic_schedule_due(now(), s.last_enqueued_at, s.schedule_kind, s.every_hours, s.schedule_dow, s.schedule_hour)
     and not exists (select 1 from public.synthetic_jobs where status in ('queued', 'running')) then
    if s.schedule_kind = 'daily' then
      -- strategy=coverage: o worker ordena por falhas recentes e cenários testados há mais tempo; report_quiet: só manda
      -- o relatório no WhatsApp quando há algo a olhar.
      v_cfg := jsonb_build_object('personas', '[]'::jsonb, 'only', '[]'::jsonb, 'styles', 'all', 'reps', 1, 'llm', false,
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

create or replace function public.admin_synthetic_settings_save(
  _enabled boolean, _every_hours integer default null, _tpm integer default null, _lanes integer default null,
  _sample_size integer default null, _token_cap integer default null, _report_whatsapp boolean default null,
  _schedule_kind text default null, _schedule_dow integer default null, _schedule_hour integer default null)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_current_user_admin() then raise exception 'not authorized'; end if;
  if _schedule_kind is not null and _schedule_kind not in ('weekly', 'interval', 'daily') then raise exception 'invalid schedule kind'; end if;
  update public.synthetic_settings set
    last_enqueued_at = case when coalesce(_enabled, enabled) and not enabled then now() else last_enqueued_at end,
    enabled = coalesce(_enabled, enabled),
    every_hours = greatest(1, least(168, coalesce(_every_hours, every_hours))),
    tpm = greatest(20000, least(400000, coalesce(_tpm, tpm))),
    lanes = greatest(1, least(4, coalesce(_lanes, lanes))),
    sample_size = greatest(20, least(600, coalesce(_sample_size, sample_size))),
    token_cap = greatest(100000, least(5000000, coalesce(_token_cap, token_cap))),
    report_whatsapp = coalesce(_report_whatsapp, report_whatsapp),
    schedule_kind = coalesce(_schedule_kind, schedule_kind),
    schedule_dow = greatest(0, least(6, coalesce(_schedule_dow, schedule_dow))),
    schedule_hour = greatest(0, least(23, coalesce(_schedule_hour, schedule_hour)))
   where id = 1;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.admin_synthetic_settings_save(boolean, integer, integer, integer, integer, integer, boolean, text, integer, integer) from public, anon;
grant execute on function public.admin_synthetic_settings_save(boolean, integer, integer, integer, integer, integer, boolean, text, integer, integer) to authenticated;


-- Liga a diária (3h, 40 conversas). Só troca quem ainda está na semanal; quem escolheu "intervalo" no painel fica como está.
-- last_enqueued_at = agora: a primeira diária é a próxima 3h, não já.
update public.synthetic_settings
   set schedule_kind = 'daily', sample_size = 40, schedule_hour = 3, last_enqueued_at = now()
 where id = 1 and schedule_kind = 'weekly';
