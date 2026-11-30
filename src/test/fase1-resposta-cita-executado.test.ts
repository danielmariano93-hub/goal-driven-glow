import { describe, expect, it } from "vitest";
import { periodMismatch, validateAgainstEvidence } from "../../supabase/functions/_shared/agent/core/TruthValidator";
import { guardComposedReply } from "../../supabase/functions/_shared/agent/v3/ConversationalComposerV3";

const NOV = { from: "2026-11-01", to: "2026-11-15" };

describe("F3: TruthValidator reconhece datas e meses fora da janela executada", () => {
  it("ISO, dd/mm e nome de mês", () => {
    expect(periodMismatch("Gastou R$ 10 em 2026-10-03.", NOV)).toBe("2026-10-03");
    expect(periodMismatch("De 01/10 a 15/10 você gastou R$ 10.", NOV)).toBe("01/10");
    expect(periodMismatch("Do dia 1 ao 15 de outubro você gastou R$ 10.", NOV)).toBe("mês 10");
  });
  it("aceita o que está dentro da janela", () => {
    expect(periodMismatch("De 01/11 a 15/11 de novembro você gastou R$ 10.", NOV)).toBeNull();
    expect(periodMismatch("Entre 28/12 e 03/01 foram R$ 5.", { from: "2026-12-28", to: "2027-01-03" })).toBeNull();
  });
  it("comparações podem citar a janela de referência", () => {
    expect(periodMismatch("Comparado com outubro, você gastou menos.", NOV)).toBeNull();
  });
  it("vira issue period_mismatch no veredito", () => {
    const verdict = validateAgainstEvidence("Em outubro você gastou R$ 100,00.", [{ tool_name: "analyze_spending", ok: true, result: { total: 100 } }], NOV);
    expect(verdict.issues.some((i) => i.type === "period_mismatch")).toBe(true);
  });
});

describe("F3: o compositor não nomeia mês que não foi executado", () => {
  const input = (text_body: string) => ({
    kind: "answer",
    user_text: "quanto gastei do dia 1 ao dia 15 de outubro?",
    deterministic_body: text_body,
    evidence: [{ period: { from: "2026-11-01", to: "2026-11-15" }, total: 100 }],
    history: [],
  }) as never;
  it("pedido de outubro + execução em novembro: dizer 'outubro' é barrado", () => {
    const g = guardComposedReply({ text: "Do dia 1 ao 15 de outubro você gastou R$ 100,00.", input: input("De 01/11 a 15/11 você gastou R$ 100,00.") });
    expect(g.violations).toContain("month_not_in_evidence:10");
  });
  it("mês da janela executada passa", () => {
    const g = guardComposedReply({ text: "Do dia 1 ao 15 de novembro você gastou R$ 100,00.", input: input("De 01/11 a 15/11 você gastou R$ 100,00.") });
    expect(g.violations.filter((v) => v.startsWith("month_"))).toEqual([]);
  });
});
