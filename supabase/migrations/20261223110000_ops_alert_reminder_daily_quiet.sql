-- Lembrete "Ainda ativo" de alerta aberto: no máximo 1 vez por dia e nunca de madrugada (22h–8h de São Paulo).
-- Antes: o alerta "Falhas de entrega" (aberto em 18/12 pela queda do WhatsApp de 16 a 21/12) repetia a cada 2 h,
-- inclusive de madrugada, no WhatsApp do dono. Pedido do dono em 23/12/2026.
-- Só o lembrete muda: alerta novo (inclusive crítico) e o aviso de "Resolvido" continuam saindo na hora, a qualquer hora.
-- Reverter: update ops_alert_settings set renotify_minutes = 120, reminder_quiet_start_hour = null where id = 1;
alter table public.ops_alert_settings
  add column if not exists reminder_quiet_start_hour smallint check (reminder_quiet_start_hour between 0 and 23),
  add column if not exists reminder_quiet_end_hour smallint check (reminder_quiet_end_hour between 0 and 23);

update public.ops_alert_settings
   set renotify_minutes = 1440,
       reminder_quiet_start_hour = coalesce(reminder_quiet_start_hour, 22),
       reminder_quiet_end_hour = coalesce(reminder_quiet_end_hour, 8)
 where id = 1;

-- Horário silencioso dos lembretes (fuso de São Paulo). Sem início ou fim configurado = sem horário silencioso.
create or replace function public.ops_reminder_quiet_now(_start smallint, _end smallint, _at timestamptz default now())
returns boolean
language sql
stable
set search_path to 'public'
as $$
  select case
    when _start is null or _end is null or _start = _end then false
    when _start < _end then extract(hour from _at at time zone 'America/Sao_Paulo') >= _start
                         and extract(hour from _at at time zone 'America/Sao_Paulo') < _end
    else extract(hour from _at at time zone 'America/Sao_Paulo') >= _start
      or extract(hour from _at at time zone 'America/Sao_Paulo') < _end
  end
$$;
revoke all on function public.ops_reminder_quiet_now(smallint, smallint, timestamptz) from public, anon, authenticated;
grant execute on function public.ops_reminder_quiet_now(smallint, smallint, timestamptz) to service_role;

do $$
declare d text;
begin
  d := pg_get_functiondef('public.ops_alerts_sync(jsonb)'::regprocedure);
  if d like '%ops_reminder_quiet_now(%' then
    return; -- já aplicado
  end if;
  d := replace(d,
    'elsif s.renotify_minutes > 0 and o.notified_at < now() - make_interval(mins => s.renotify_minutes) then',
    'elsif s.renotify_minutes > 0 and o.notified_at < now() - make_interval(mins => s.renotify_minutes)
            and not public.ops_reminder_quiet_now(s.reminder_quiet_start_hour, s.reminder_quiet_end_hour) then');
  if d not like '%ops_reminder_quiet_now(%' then raise exception 'patch_not_applied: ops_alerts_sync'; end if;
  execute d;
end $$;
