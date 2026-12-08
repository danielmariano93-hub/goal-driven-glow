-- Lista de telefones que NUNCA recebem WhatsApp de saída. Checada no único ponto por onde o WhatsApp sai de verdade
-- (worker `whatsapp-send`), então cobre lembrete de rolê, proativo e resposta a mensagem da pessoa, e vale para
-- cadastro novo com o mesmo número. NÃO bloqueia a conta nem as notificações no app — só o canal WhatsApp.
-- Os números são dados operacionais: entram por operação no banco (admin), NUNCA semeados aqui (seria PII em repo).
create table if not exists public.whatsapp_blocklist (
  phone_digits text primary key,            -- só dígitos, para casar formatos diferentes do mesmo número
  phone_e164   text not null,
  reason       text,
  created_by   uuid,
  created_at   timestamptz not null default now()
);
alter table public.whatsapp_blocklist enable row level security;  -- sem policy: só service_role (o worker) enxerga

comment on table public.whatsapp_blocklist is
  'Números que nunca recebem WhatsApp de saída (checado no worker whatsapp-send). Não bloqueia conta nem app.';

-- Só dígitos de um telefone (casa +55 11 9..., 5511..., etc. para o mesmo número).
create or replace function public.wa_phone_digits(p text)
  returns text language sql immutable set search_path = '' as $$
  select regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g')
$$;
revoke all on function public.wa_phone_digits(text) from public, anon, authenticated;
grant execute on function public.wa_phone_digits(text) to service_role;
