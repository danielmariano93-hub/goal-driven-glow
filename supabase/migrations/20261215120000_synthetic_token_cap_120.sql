-- Bateria semanal: cobrir as 120 conversas sorteadas, não só ~55.
-- Com 800 mil tokens a rodada parava em 54–58 conversas (01/12, 08/12, 15/12: 14–15 mil tokens por conversa), e
-- metade das conversas sorteadas ficava sem teste toda semana. 120 × ~15 mil ≈ 1,8 milhão; 2 milhões dá folga.
-- O limite continua existindo como trava de custo: se uma rodada passar dele, fecha com o que testou e avisa.
alter table public.synthetic_settings alter column token_cap set default 2000000;

-- Só sobe quem ainda está no padrão antigo; um valor escolhido no painel de admin fica como está.
update public.synthetic_settings set token_cap = 2000000 where id = 1 and token_cap = 800000;
