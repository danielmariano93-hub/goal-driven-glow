import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { canonicalLifeKey, dedupeNotes, normalizeNoteText } from "@/lib/engine/memoryKeys";

describe("chave canônica das notas de relacionamento (C1)", () => {
  it("a mesma nota sempre gera a mesma chave, seja qual for a chave que o modelo inventar", () => {
    const a = canonicalLifeKey("preference", "Prefere explicação detalhada sobre o caixa negativo");
    const b = canonicalLifeKey("preference", "  prefere EXPLICACAO detalhada sobre o caixa negativo! ");
    expect(a).toBe("life:preference:prefere_explicacao_detalhada_sobre_o_caixa_negativo");
    expect(b).toBe(a);
  });
  it("mesmo resultado da normalização em SQL da migração (medido no banco)", () => {
    expect(normalizeNoteText("Prefere explicação detalhada sobre o caixa negativo")).toBe("prefere_explicacao_detalhada_sobre_o_caixa_negativo");
    expect(normalizeNoteText("Ação, ênfase, ômega, çã, ñ")).toBe("acao_enfase_omega_ca_n");
  });
  it("tema desconhecido vira 'context'; nota vazia não grava", () => {
    expect(canonicalLifeKey("qualquer", "Algo")).toBe("life:context:algo");
    expect(canonicalLifeKey("concern", "  !!! ")).toBeNull();
  });
  it("chave cabe no limite do gravador (120)", () => {
    expect(canonicalLifeKey("preference", "x ".repeat(200))!.length).toBeLessThanOrEqual(120);
  });
  it("leitura sem textos repetidos", () => {
    expect(dedupeNotes(["Sentiu preocupação", "sentiu preocupacao", "Outra coisa"])).toEqual(["Sentiu preocupação", "Outra coisa"]);
  });
});

describe("ligações (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("o gravador usa a chave canônica, não a do modelo", () => {
    const src = read("supabase/functions/_shared/agent/core/AgentCoreV2.ts");
    expect(src).toMatch(/const key = canonicalLifeKey\(String\(note\.kind \?\? ""\), String\(note\.note \?\? ""\)\)/);
    expect(src).not.toMatch(/key: `life:\$\{note\.key\}`/);
  });
  it("o modelo da pessoa ignora notas fundidas e repetidas", () => {
    const src = read("supabase/functions/_shared/proactive/profileLoaders.ts");
    expect(src).toMatch(/dedupeNotes\(/);
    expect(src).toMatch(/!row\.expires_at \|\| Date\.parse\(String\(row\.expires_at\)\) > nowMs/);
  });
  it("a consolidação funde sem perder texto diferente e guarda a origem", () => {
    const sql = read("supabase/migrations/20261202010000_memory_life_consolidate.sql");
    expect(sql).toMatch(/PARTITION BY user_id, topic, slug ORDER BY created_at, id/);
    expect(sql).toMatch(/'merged_from', to_jsonb\(array_remove\(g\.keys, m\.key\)\)/);
    expect(sql).toMatch(/'merged_into', g\.kept_id/);
    expect(sql).not.toMatch(/DELETE FROM/i);
    expect(sql).toMatch(/translate\(lower\(coalesce\(value->>'note', ''\)\),\s*'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'\)/);
  });
});
