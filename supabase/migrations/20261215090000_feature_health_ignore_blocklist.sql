-- Alerta falso "Feature com problema: Falhas de entrega" (feature_proactive_failure_rate), aberto em 14/12/2026 22:20 UTC:
-- "8 de 29 entregas falharam em 7 dias". As 8 eram todas para o número da lista de não-contato
-- (whatsapp_blocklist, pedido do dono): communication_deliveries com status 'failed' e reason 'blocklist:whatsapp'.
-- Bloqueio é decisão de produto, não falha de entrega. A conta passa a ignorá-lo (mesma regra do PR #556 para o
-- alerta de envio). Sem os bloqueios: 0 de 21. Falha de verdade continua contando.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.feature_health_snapshot()'::regprocedure);
  if d like '%coalesce(reason, '''') not like ''blocklist:%%''%' then
    return; -- já aplicado
  end if;
  d := replace(d, 'failed7, wa7 from public.communication_deliveries where channel = ''whatsapp'' and created_at > now() - interval ''7 days''',
                  'failed7, wa7 from public.communication_deliveries where channel = ''whatsapp'' and created_at > now() - interval ''7 days''
       and coalesce(reason, '''') not like ''blocklist:%''');
  if d not like '%coalesce(reason, '''') not like ''blocklist:%%''%' then raise exception 'patch_not_applied: feature_health_snapshot'; end if;
  execute d;
end $$;
