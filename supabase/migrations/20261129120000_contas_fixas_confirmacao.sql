-- Contas fixas (aba Gastos): valor do mês confirmado pelo usuário quando a conta ainda não foi lançada.
-- Não é lançamento: não entra em consumo nem saldo. Quando o lançamento real chega, ele é que vale.
CREATE TABLE IF NOT EXISTS public.fixed_bill_confirmations (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  category_id uuid NOT NULL REFERENCES public.categories(id) ON DELETE CASCADE,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, category_id, month)
);

ALTER TABLE public.fixed_bill_confirmations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fixed_bill_confirmations_own ON public.fixed_bill_confirmations;
CREATE POLICY fixed_bill_confirmations_own ON public.fixed_bill_confirmations
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.fixed_bill_confirmations TO authenticated;
