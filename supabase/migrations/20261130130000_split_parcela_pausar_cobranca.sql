-- Divisão do rolê: pausar a cobrança de UMA parcela (ex.: atraso combinado pessoalmente), mantendo os
-- lembretes das próximas. A parcela continua devida (saldo e recebíveis não mudam); só não gera cobrança.
ALTER TABLE public.shared_expense_installments
  ADD COLUMN IF NOT EXISTS reminders_paused_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminders_paused_reason text;

CREATE OR REPLACE FUNCTION public.split_installment_is_eligible(p_installment_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.split_receivables_v1 r
      JOIN public.shared_expense_participants p ON p.id = r.participant_id
      JOIN public.shared_expense_installments i ON i.id = r.installment_id
     WHERE r.installment_id = p_installment_id
       AND r.split_status = 'active' AND r.deleted_at IS NULL AND r.reminder_enabled
       AND r.due_date IS NOT NULL
       AND r.settlement_status IN ('pending','partial')
       AND r.balance_due > 0
       AND r.opt_out_at IS NULL
       AND p.reminders_paused_at IS NULL
       AND i.reminders_paused_at IS NULL
       AND (r.phone_e164 IS NOT NULL OR r.linked_user_id IS NOT NULL)
  );
$function$;
