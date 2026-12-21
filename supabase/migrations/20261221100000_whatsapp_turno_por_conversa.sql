-- 1) Um turno por conversa no WhatsApp (conversation_turn_lock.v1).
--    Quando o servidor do WhatsApp voltou da queda de 16–21/12, entregou de uma vez as 30 mensagens guardadas.
--    Os turnos da mesma pessoa rodaram em paralelo, um rascunho de lançamento derrubou o outro
--    (índice pc_one_pending_per_conv) e 7 de 19 gastos não foram registrados.
--    A vez da conversa é um aluguel curto: quem pega renova enquanto roda e devolve no fim; se o turno morrer,
--    o aluguel expira sozinho e a conversa não trava.
-- 2) Conferir o servidor do WhatsApp a cada ciclo (5 min) em vez de a cada 12 h.
--    waha_check_hours = 0 passa a significar "a cada ciclo do ops-alerts-tick" e vira o padrão.
--    A queda de 16/12 só apareceu 5 h depois por causa do intervalo de 12 h.

create table if not exists public.conversation_turn_locks (
  conversation_id uuid primary key,
  holder text not null,
  lease_expires_at timestamptz not null,
  acquired_at timestamptz not null default now()
);
alter table public.conversation_turn_locks enable row level security;
revoke all on table public.conversation_turn_locks from public, anon, authenticated;

create or replace function public.conversation_turn_lock_acquire(p_conversation_id uuid, p_holder text, p_lease_seconds integer default 60)
returns boolean
language plpgsql
security definer
set search_path = 'public'
as $$
declare
  v_lease interval := make_interval(secs => greatest(5, least(300, coalesce(p_lease_seconds, 60))));
  v_rows integer;
begin
  if p_conversation_id is null or coalesce(btrim(p_holder), '') = '' then return false; end if;
  insert into public.conversation_turn_locks as l (conversation_id, holder, lease_expires_at, acquired_at)
  values (p_conversation_id, p_holder, now() + v_lease, now())
  on conflict (conversation_id) do update
     set holder = excluded.holder,
         lease_expires_at = excluded.lease_expires_at,
         acquired_at = case when l.holder = excluded.holder then l.acquired_at else now() end
   where l.holder = excluded.holder or l.lease_expires_at < now();
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;
revoke all on function public.conversation_turn_lock_acquire(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.conversation_turn_lock_acquire(uuid, text, integer) to service_role;

create or replace function public.conversation_turn_lock_release(p_conversation_id uuid, p_holder text)
returns void
language sql
security definer
set search_path = 'public'
as $$
  delete from public.conversation_turn_locks where conversation_id = p_conversation_id and holder = p_holder
$$;
revoke all on function public.conversation_turn_lock_release(uuid, text) from public, anon, authenticated;
grant execute on function public.conversation_turn_lock_release(uuid, text) to service_role;

-- 2) Intervalo da checagem do WhatsApp: 0 = a cada ciclo (5 min).
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'public.ops_alert_settings'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%waha_check_hours%'
  loop
    execute format('alter table public.ops_alert_settings drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.ops_alert_settings
  add constraint ops_alert_settings_waha_check_hours_check check (waha_check_hours between 0 and 168),
  alter column waha_check_hours set default 0;
update public.ops_alert_settings set waha_check_hours = 0 where id = 1;

create or replace function public.admin_ops_alert_settings_save(_enabled boolean, _ntfy_topic text, _notify_whatsapp boolean, _renotify_minutes integer, _whatsapp_to text, _waha_check_hours integer default null)
returns jsonb
language plpgsql
security definer
set search_path = 'public'
as $$
begin
  if not public.is_current_user_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  update public.ops_alert_settings
     set enabled = coalesce(_enabled, enabled),
         ntfy_topic = nullif(btrim(coalesce(_ntfy_topic, '')), ''),
         notify_whatsapp = coalesce(_notify_whatsapp, notify_whatsapp),
         renotify_minutes = greatest(0, least(1440, coalesce(_renotify_minutes, renotify_minutes))),
         whatsapp_to = nullif(regexp_replace(coalesce(_whatsapp_to, ''), '[^0-9+]', '', 'g'), ''),
         waha_check_hours = greatest(0, least(168, coalesce(_waha_check_hours, waha_check_hours))),
         updated_at = now()
   where id = 1;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.admin_ops_alert_settings_save(boolean, text, boolean, integer, text, integer) from public, anon;
grant execute on function public.admin_ops_alert_settings_save(boolean, text, boolean, integer, text, integer) to authenticated;
