// A bateria semanal sorteia 120 conversas, mas o limite de 800 mil tokens cortava a rodada em 54–58 (15/12/2026).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(`${process.cwd()}/supabase/migrations/20261215120000_synthetic_token_cap_120.sql`, "utf8");

describe("bateria semanal cobre as 120 conversas", () => {
  it("limite padrão sobe para 2 milhões, dentro da faixa aceita (100 mil a 5 milhões)", () => {
    expect(sql).toContain("alter column token_cap set default 2000000");
    const tokensPerConversation = 15_100; // maior média observada nas rodadas de dezembro
    expect(120 * tokensPerConversation).toBeLessThan(2_000_000);
    expect(2_000_000).toBeLessThanOrEqual(5_000_000);
  });
  it("só altera quem ainda está no padrão antigo", () => {
    expect(sql).toMatch(/update public\.synthetic_settings set token_cap = 2000000 where id = 1 and token_cap = 800000;/);
  });
});
