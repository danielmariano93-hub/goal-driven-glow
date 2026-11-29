-- Contas fixas: o usuário tira uma categoria da lista ou inclui outra. Vale para todos os meses.
CREATE TABLE IF NOT EXISTS public.fixed_bill_preferences (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  category_id uuid NOT NULL REFERENCES public.categories(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('include', 'exclude')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, category_id)
);

ALTER TABLE public.fixed_bill_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fixed_bill_preferences_own ON public.fixed_bill_preferences;
CREATE POLICY fixed_bill_preferences_own ON public.fixed_bill_preferences
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.fixed_bill_preferences TO authenticated;
