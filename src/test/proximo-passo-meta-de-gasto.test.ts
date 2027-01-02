/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures parciais de banco */
// Incidente de 16/12/2026: "Me traga uma sugestão de próximo passo objetivo para a
// meta de lazer" respondeu sobre a meta "Dizimo", com duas linhas "Ajuste em Sem
// categoria" e a sugestão de pôr limite em "Dívidas e empréstimos". A meta de Lazer
// é um teto de gasto do mês; o próximo passo dela é ritmo de gasto por dia.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../supabase/functions/_shared/engine/metrics", () => ({
  computeAgentSnapshot: async () => ({
    current_month_income: 9000,
    current_month_expense: 7000,
    estimated_income_events: [],
    active_category_goals: [{
      goal_id: "g-lazer", category_id: "cat-lazer", category_name: "Lazer", status: "on_track",
      target_amount: 1165.08, actual_spend: 299.06, remaining_amount: 866.02,
      remaining_days: 15, daily_allowance: 57.73, supports_daily_budget: true,
      elapsed_days: 16, total_days: 31, projected_final_spend: 703.31, projected_overage: 0,
      projection_method: "linear",
    }],
    top_category_goal: null,
  }),
}));

import { todaySaoPaulo } from "../../supabase/functions/_shared/agent/parser";
import { categoryGoalNextStep, get_goal_strategy } from "../../supabase/functions/_shared/agent/tools";
import { computeGoalStrategy, isNotDiscretionaryCategory } from "../../supabase/functions/_shared/agent/goalStrategyTool";
import { formatGoalStrategy } from "../../supabase/functions/_shared/agent/core/DeterministicAnswersImpl";
import { namedGoalFrom, resolveBrainAdvisory } from "../../supabase/functions/_shared/agent/core/BrainAdvisoryBridge";

const PHRASE = "Me traga uma sugestão de próximo passo objetivo para a meta de lazer";

function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function fakeSb() {
  const month = todaySaoPaulo().slice(0, 7);
  const prior = shiftMonth(month, -1);
  const tx = (category_id: string | null, amount: number, ym: string) => ({
    amount, category_id, type: "expense", status: "confirmed", movement_kind: null,
    occurred_at: `${ym}-05`, payment_method: "pix", credit_card_id: null, refund_of_transaction_id: null,
  });
  const tables: Record<string, any[]> = {
    goals: [{ id: "g-dizimo", name: "Dizimo", kind: "savings", status: "active", target_amount: 1, target_date: null, monthly_target: null }],
    goal_contributions: [],
    investments: [],
    shared_goals: [],
    shared_goal_members: [],
    categories: [
      { id: "cat-debt", name: "Dívidas e empréstimos", slug: null },
      { id: "cat-lazer", name: "Lazer", slug: "lazer" },
      { id: "cat-merc", name: "Mercado", slug: "mercado" },
    ],
    transactions: [
      tx("cat-debt", 2500, month), tx("cat-debt", 700, prior),
      tx("cat-merc", 1200, month), tx("cat-merc", 400, prior),
      // dois ids sem nome conhecido: antes viravam duas linhas "Sem categoria"
      tx("cat-x1", 900, month), tx("cat-x1", 100, prior),
      tx("cat-x2", 300, month), tx("cat-x2", 50, prior),
    ],
  };
  return {
    from(table: string) {
      const rows = tables[table] ?? [];
      const builder: any = {
        select: () => builder, eq: () => builder, gte: () => builder, lte: () => builder,
        in: () => builder, or: () => builder, order: () => builder, limit: () => builder,
        range: () => builder, neq: () => builder, not: () => builder, is: () => builder,
        then: (resolve: any) => resolve({ data: rows, error: null }),
      };
      return builder;
    },
  } as any;
}

describe("próximo passo de meta de gasto nomeada", () => {
  it("a frase do incidente leva o nome da meta até o plano", () => {
    expect(namedGoalFrom(PHRASE)).toBe("lazer");
    const out = resolveBrainAdvisory({
      version: "conversation_turn_contract.v2", act: "new_request", mode: "read", domain: "advisory",
      advisory_kind: "goal_strategy", canonical_request: PHRASE, inherit_focus: false,
      focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
      action: null, direct_reply: null, clarification_question: null,
      resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
      reference: null,
    } as any);
    expect(out?.capability).toMatchObject({ required_tool: "get_goal_strategy", tool_args: { goal: "lazer" } });
  });

  it.each([
    ["Qual o próximo passo da meta de alimentação deste mês?", "alimentacao"],
    ["como bater a meta da viagem?", "viagem"],
    ["plano para minha meta de gastos com lazer", "lazer"],
  ])("extrai o nome em %s", (text, name) => {
    expect(namedGoalFrom(text)).toBe(name);
  });

  it.each([
    "Qual o meu próximo passo para a meta de economia?",
    "Como bato minhas metas?",
    "Me dá um plano pra minha meta",
  ])("frase sem nome de meta não inventa um: %s", (text) => {
    expect(namedGoalFrom(text)).toBeUndefined();
  });

  it("responde sobre Lazer com ritmo, valor por dia e projeção, sem falar de outra meta", async () => {
    const out: any = await get_goal_strategy({ sb: fakeSb(), user_id: "u" } as any, { goal: "lazer" });
    expect(out.ok).toBe(true);
    expect(out.result.kind).toBe("category_spending_goal");
    expect(out.result.category_goal).toMatchObject({
      name: "Lazer", limit: 1165.08, spent: 299.06, remaining: 866.02,
      days_left: 15, daily_allowance: 57.73, daily_average: 18.69, forecast: "on_track",
    });
    const reply = formatGoalStrategy(out.result);
    expect(reply).toMatch(/Meta de Lazer/);
    expect(reply).toMatch(/57,73 por dia nos 15 dias/);
    expect(reply).toMatch(/18,69 por dia/);
    expect(reply).toMatch(/703,31, dentro do limite/);
    expect(reply).toMatch(/Próximo passo: Mantenha até R\$ 57,73 por dia em Lazer nos próximos 15 dias; no ritmo atual devem sobrar R\$ 461,77/);
    expect(reply).not.toMatch(/Dizimo|Sem categoria|Dívidas/);
  });

  it("nome que não bate com nenhuma meta é dito, sem responder sobre outra meta", async () => {
    const out: any = await get_goal_strategy({ sb: fakeSb(), user_id: "u" } as any, { goal: "viagem" });
    const reply = formatGoalStrategy(out.result);
    expect(reply).toMatch(/Não encontrei uma meta chamada "viagem"/);
    expect(reply).toMatch(/Dizimo, Lazer/);
    expect(reply).not.toMatch(/Próximo passo/);
  });

  it("plano geral não sugere limite em 'Sem categoria' nem cortar dívida", async () => {
    const result = await computeGoalStrategy(fakeSb(), "u", {});
    const reply = formatGoalStrategy(result);
    expect(reply).not.toMatch(/Dívidas e empréstimos/);
    expect(reply).not.toMatch(/Sem categoria/);
    expect(reply).toMatch(/Ajuste em Mercado/);
  });

  it("meta acima do limite: segurar gastos", () => {
    const step = categoryGoalNextStep({ name: "Lazer", target: 500, achieved: 620, remaining_days: 10, elapsed_days: 20, forecast: "exceeded" });
    expect(step.category_goal.next_action).toMatch(/Segure novos gastos em Lazer.*passou em R\$ 120,00/);
  });

  it("meta em risco: teto por dia contra o ritmo atual", () => {
    const step = categoryGoalNextStep({
      name: "Mercado", target: 1000, achieved: 800, remaining_days: 10, elapsed_days: 20,
      daily_allowance: 20, projected_final_spend: 1200, projected_overage: 200, forecast: "at_risk",
    });
    expect(step.category_goal.next_action).toMatch(/Gaste no máximo R\$ 20,00 por dia em Mercado nos próximos 10 dias.*média é R\$ 40,00/);
    expect(formatGoalStrategy(step)).toMatch(/200,00 acima do limite/);
  });

  it("dívida, aplicação e imposto não são gasto de escolha", () => {
    expect(isNotDiscretionaryCategory("Dívidas e empréstimos")).toBe(true);
    expect(isNotDiscretionaryCategory("Aplicações e Resgates", "aplicacoes-e-resgates")).toBe(true);
    expect(isNotDiscretionaryCategory("Lazer", "lazer")).toBe(false);
    expect(isNotDiscretionaryCategory("Mercado", "mercado")).toBe(false);
  });
});
