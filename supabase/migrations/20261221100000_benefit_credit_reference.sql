-- Ticket Alimentação: competência do crédito. Recarga que cai antes do dia previsto (ex.: empresa antecipa a de 27/12
-- para 18/12) pertence ao ciclo que ela paga, não ao dia em que caiu. O motor (`benefit_wallet.v2`) deduz isso sozinho;
-- esta coluna guarda só a escolha explícita da pessoa ("este crédito é do próximo ciclo / deste ciclo / extra").
-- Coluna nova e opcional: linhas existentes ficam como estão (vazio = o motor deduz).
ALTER TABLE public.benefit_entries ADD COLUMN IF NOT EXISTS reference_on date;

ALTER TABLE public.benefit_entries DROP CONSTRAINT IF EXISTS benefit_entries_reference_only_credit;
ALTER TABLE public.benefit_entries ADD CONSTRAINT benefit_entries_reference_only_credit
  CHECK (reference_on IS NULL OR kind = 'credit');

COMMENT ON COLUMN public.benefit_entries.reference_on IS
  'Só crédito: dia previsto da recarga que este crédito paga, informado pela pessoa. NULL = o motor deduz pela data.';
