-- A rotina diária (03:15 UTC) e a de 15 em 15 minutos rodam no mesmo minuto; as duas apagam e reinserem o
-- mesmo dia e a segunda batia em chave duplicada em product_daily_value. Um trava por transação faz uma esperar a outra.
-- Já aplicada no banco em 17/12.
DO $$
DECLARE v_def text;
BEGIN
  v_def := pg_get_functiondef('public.refresh_product_aggregates_full(integer)'::regprocedure);
  IF position('pg_advisory_xact_lock' in v_def) = 0 THEN
    v_def := replace(v_def,
      E'BEGIN\n  -- product_daily_value',
      E'BEGIN\n  PERFORM pg_advisory_xact_lock(hashtext(''refresh_product_aggregates''));\n  -- product_daily_value');
    IF position('pg_advisory_xact_lock' in v_def) = 0 THEN
      RAISE EXCEPTION 'ponto de inserção do trava não encontrado';
    END IF;
    EXECUTE v_def;
  END IF;
END $$;
