-- Contas sintéticas (bateria de teste) são apagadas e recriadas a cada rodada. Auditar cada exclusão delas
-- gravava ~7.500 linhas (11 MB) por dia de teste em ledger_corrections. Clientes reais seguem auditados igual.
CREATE OR REPLACE FUNCTION public.audit_transaction_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM public.synthetic_users su WHERE su.user_id = OLD.user_id) THEN
    RETURN OLD;
  END IF;
  INSERT INTO public.ledger_corrections(user_id,correction_kind,transaction_id,document_id,account_id,amount_before,amount_after,cash_impact,reason,evidence,snapshot_before,actor_id)
  VALUES(OLD.user_id,'hard_delete',OLD.id,OLD.source_document_id,OLD.account_id,OLD.amount,NULL,CASE WHEN OLD.type='income' THEN -OLD.amount ELSE OLD.amount END,'transaction_deleted',jsonb_build_object('origin',OLD.origin,'import_source_id',OLD.import_source_id),to_jsonb(OLD),auth.uid());
  UPDATE public.extracted_items SET status='needs_review',updated_at=now() WHERE transaction_id=OLD.id AND user_id=OLD.user_id;
  RETURN OLD;
END
$function$;
