-- Alarme crítico falso "O Nino não está conseguindo enviar mensagens no WhatsApp":
-- desde 09/12/2026, cada mensagem para um número da lista de não-contato (whatsapp_blocklist, pedido do dono)
-- ficava como 'dead' com last_error 'blocklist:whatsapp' e o vigia contava isso como falha de envio.
-- Resultado: ~20 alertas críticos em 5 dias, todos falsos, sem nenhuma falha real de entrega.
-- Bloqueio é decisão de produto, não falha: o vigia passa a ignorá-lo. Falha de verdade continua alertando.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.ops_alerts_evaluate()'::regprocedure);
  if d like '%not like ''blocklist:%%''%' then
    return; -- já aplicado
  end if;
  d := replace(d, 'where o.kind <> ''notification''',
                  'where o.kind <> ''notification''
     and coalesce(o.last_error, '''') not like ''blocklist:%''');
  if d not like '%not like ''blocklist:%%''%' then raise exception 'patch_not_applied: ops_alerts_evaluate'; end if;
  execute d;
end $$;
