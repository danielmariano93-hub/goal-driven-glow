-- memory_keys.v1 (C1): consolida as notas de relacionamento (`life:*`) repetidas.
-- Causa: o modelo inventava uma chave por turno e o gravador só evitava duplicata pela chave (43 notas, 19 textos;
-- uma repetida 20 vezes). Daqui para frente a chave nasce do texto (src/lib/engine/memoryKeys.ts, mesma normalização).
-- Fusão sem perda: por (pessoa, tema, texto normalizado) fica a nota MAIS ANTIGA, com a chave canônica e a lista das
-- chaves fundidas (`merged_from`); as cópias de texto idêntico expiram (`merged_into`) e saem pela rotina de memória.
CREATE TEMP TABLE memory_life_groups ON COMMIT DROP AS
WITH n AS (
  SELECT id, user_id, key, created_at, updated_at,
         CASE WHEN value->>'topic' IN ('preference','concern','plan','constraint','goal_priority','tone','contact_window','life_plan')
              THEN value->>'topic' ELSE 'context' END AS topic,
         left(btrim(regexp_replace(translate(lower(coalesce(value->>'note', '')),
              'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'), '[^a-z0-9]+', '_', 'g'), '_'), 80) AS slug
    FROM public.agent_memory
   WHERE kind = 'context' AND key LIKE 'life:%' AND (expires_at IS NULL OR expires_at > now())
)
SELECT n.*,
       row_number() OVER (PARTITION BY user_id, topic, slug ORDER BY created_at, id) AS rn,
       array_agg(key) OVER (PARTITION BY user_id, topic, slug) AS keys,
       max(updated_at) OVER (PARTITION BY user_id, topic, slug) AS last_updated,
       first_value(id) OVER (PARTITION BY user_id, topic, slug ORDER BY created_at, id) AS kept_id
  FROM n
 WHERE slug <> '';

-- 1) Cópias: expiram e liberam a chave (nada de texto diferente é tocado).
UPDATE public.agent_memory m
   SET expires_at = now(),
       key = left(m.key, 80) || ':merged:' || m.id::text,
       value = m.value || jsonb_build_object('merged_into', g.kept_id, 'memory_keys_version', 'memory_keys.v1')
  FROM memory_life_groups g
 WHERE m.id = g.id AND g.rn > 1;

-- 2) Nota que fica: chave canônica + de onde veio.
UPDATE public.agent_memory m
   SET key = 'life:' || g.topic || ':' || g.slug,
       value = m.value || jsonb_build_object('merged_from', to_jsonb(array_remove(g.keys, m.key)), 'memory_keys_version', 'memory_keys.v1'),
       updated_at = g.last_updated
  FROM memory_life_groups g
 WHERE m.id = g.id AND g.rn = 1;
