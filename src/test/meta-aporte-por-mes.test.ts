// Rodada de 01/01 (X-557cfdec): para um casal que sobra ~R$ 3 mil por mês, o próximo passo da meta "Viagem Europa"
// sugeria R$ 195,76 (só o corte possível no consumo) e o texto dizia "transferindo R$ 195,76 hoje".
import { describe, expect, it } from "vitest";
import { goalMonthlyAmount } from "../../supabase/functions/_shared/agent/behaviorWealth";
import { guardComposedReply } from "../../supabase/functions/_shared/agent/v3/ConversationalComposerV3";

describe("valor sugerido para a meta acompanha a sobra real", () => {
  it("metade da sobra mensal, limitada ao que a meta pede no prazo", () => {
    expect(goalMonthlyAmount({ sustainable: 195.76, headroom: 3000, required: 1666.67 })).toBe(1500);
    expect(goalMonthlyAmount({ sustainable: 195.76, headroom: 5000, required: 1666.67 })).toBe(1666.67);
  });

  it("sem sobra, vale o corte possível no consumo; sem nenhum dos dois, não sugere valor", () => {
    expect(goalMonthlyAmount({ sustainable: 195.76, headroom: 0, required: 1666.67 })).toBe(195.76);
    expect(goalMonthlyAmount({ sustainable: 0, headroom: 0, required: 1666.67 })).toBeNull();
  });
});

describe("valor mensal sempre dito como por mês", () => {
  const body = "*Transformar folga em avanço da meta \"Viagem Europa\"*. Para chegar no prazo seriam R$ 1.666,67 por mês, e o que cabe no seu mês sem aperto é R$ 1.500,00 por mês.";
  const input = {
    kind: "advice", deterministic_body: body, user_text: "Qual o próximo passo", history: [],
    evidence: [{ stage: "fund_goal", action: { amount: 1500, amount_role: "monthly_capacity", required_amount: 1666.67, goal_name: "Viagem Europa" } }],
  } as never;

  it("'transferindo R$ 1.500,00 hoje' é barrado", () => {
    const g = guardComposedReply({ text: "Comece transferindo R$ 1.500,00 hoje para a meta \"Viagem Europa\".", input });
    expect(g.violations).toContain("monthly_amount_without_period");
  });

  it("'R$ 1.500,00 por mês' passa", () => {
    const g = guardComposedReply({ text: "Separar R$ 1.500,00 por mês já faz a meta \"Viagem Europa\" andar.", input });
    expect(g.violations).not.toContain("monthly_amount_without_period");
  });
});
