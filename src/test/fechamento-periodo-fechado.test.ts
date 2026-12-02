// "Seu fechamento mensal está pronto" sobre um mês que mal começou (02/12/2026: "não houve receita e gastou R$ 12,99.
// Isso mostra consumo alto"). A mensagem só pode falar do período já fechado, e o texto não rotula tamanho sem evidência.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { closedReviewWindow, reviewWindow } from "../../supabase/functions/_shared/agent/core/AdvisorReviewServiceV2";
import { buildNarrativeEvidencePack } from "../../supabase/functions/_shared/agent/narrative/NarrativeEvidencePack";
import { guardNarrative } from "../../supabase/functions/_shared/agent/narrative/NarrativeGuard";
import { toneRulesFor } from "../../supabase/functions/_shared/agent/narrative/TonePolicy";

const at = (iso: string) => new Date(`${iso}T15:00:00Z`);

describe("fechamento fala do período fechado", () => {
  it("mensal: no dia 2 de dezembro, o fechamento é novembro inteiro (e o atual segue sendo dezembro)", () => {
    expect(reviewWindow("monthly", at("2026-12-02"))).toMatchObject({ start: "2026-12-01", end: "2026-12-31" });
    expect(closedReviewWindow("monthly", at("2026-12-02"))).toMatchObject({ start: "2026-11-01", end: "2026-11-30", previousStart: "2026-10-01", previousEnd: "2026-10-31" });
    expect(closedReviewWindow("monthly", at("2027-01-01"))).toMatchObject({ start: "2026-12-01", end: "2026-12-31" });
    expect(closedReviewWindow("monthly", at("2028-03-05"))).toMatchObject({ start: "2028-02-01", end: "2028-02-29" });
  });
  it("semanal: numa quarta, a revisão é a semana anterior inteira (segunda a domingo)", () => {
    expect(closedReviewWindow("weekly", at("2026-12-02"))).toMatchObject({ start: "2026-11-23", end: "2026-11-29" });
    expect(closedReviewWindow("weekly", at("2026-11-30"))).toMatchObject({ start: "2026-11-23", end: "2026-11-29" });
  });
  it("só a revisão do período fechado vira mensagem (contrato estático)", () => {
    const src = readFileSync("supabase/functions/_shared/agent/core/AdvisorReviewServiceV2.ts", "utf8");
    expect(src).toMatch(/facts: weeklyFacts, notify: false/);
    expect(src).toMatch(/facts: monthlyFacts, notify: false/);
    expect(src).toMatch(/facts: closedMonthlyFacts, notify: true/);
    expect(src).toMatch(/const hasMovement = notify && facts\.transactionCount > 0/);
  });
});

describe("texto não rotula tamanho sem evidência", () => {
  const pack = buildNarrativeEvidencePack({ kind: "advisor_review_monthly", severity: "info", title: "Seu fechamento mensal está pronto", body: "As receitas somaram R$ 0,00 e o consumo somou R$ 12,99.", evidence: {} } as any);
  const rules = toneRulesFor("report" as any);
  it("reprova \"Isso mostra consumo alto\"", () => {
    const g = guardNarrative({ text: "Não houve receita e você gastou R$ 12,99. Isso mostra consumo alto.", pack, rules });
    expect(g.violations).toContain("moral_judgement");
  });
  it("aceita o texto neutro", () => {
    const g = guardNarrative({ text: "Não houve receita e você gastou R$ 12,99. Quer ver o detalhe?", pack, rules });
    expect(g.violations).not.toContain("moral_judgement");
  });
});
