/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures de pipeline com dependências parciais */
// Rodada de 02/01: "fechei dezembro com qnto no bolso" virou "saldo" de dezembro, e o retrato de saldo só mostra
// HOJE, então a resposta foi janeiro zerado. Saldo de um mês que já fechou é o resultado do mês (receitas − gastos).
import { describe, expect, it } from "vitest";
import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import { compileFinancialReadFromTurn } from "../../supabase/functions/_shared/agent/core/TurnContractFinancialAdapter";
import { runSemanticTurn } from "../../supabase/functions/_shared/agent/core/SemanticTurnPipeline";
import { buildFinancialReadContract } from "../../supabase/functions/_shared/agent/core/FinancialReadContract";
import { verifyFinancialFulfillment } from "../../supabase/functions/_shared/agent/core/ContractFulfillmentGate";
import { netResult, netScope } from "../../supabase/functions/_shared/agent/core/PeriodCalculator";

const NOW = new Date("2027-01-02T03:05:00-03:00");
const span = (value: string) => ({ value, source: "current_turn" as const, source_span: value });
const turn = (period: string | null, metric = "balance") => ({
  version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
  canonical_request: "Quanto sobrou no saldo ao fechar dezembro?", inherit_topic: false, references: [],
  tasks: [{ kind: "financial_query", family: "financial.query", metric, operation: "value", group_by: [], filters: [],
    periods: period ? [span(period)] : [], limit: null, comparison: null, combine: null }],
});

describe("saldo de um mês que já fechou é o resultado do mês", () => {
  it("'dezembro' em 02/01 vira receitas e gastos de dezembro, com a conta pelo código", () => {
    const b: any = bridgeTurnSpecV3ToRuntime(turn("dezembro") as never, NOW);
    expect(b.ok).toBe(true);
    expect(b.contract.financial_read.queries.map((q: any) => [q.metric, q.combine])).toEqual([["income_amount", "net"], ["expense_amount", "net"]]);
    expect(b.contract.focus.period_expressions).toEqual(["2026-12-01..2026-12-31"]);
  });

  it("o mês corrente e o saldo sem período seguem no retrato de hoje", () => {
    for (const period of ["este mês", null]) {
      const b: any = bridgeTurnSpecV3ToRuntime(turn(period) as never, NOW);
      expect(b.ok).toBe(true);
      expect(b.contract.financial_read.queries.map((q: any) => q.metric)).toEqual(["balance"]);
    }
  });

  it("um dia já passado ('31/12') não vira resultado do mês", () => {
    const b: any = bridgeTurnSpecV3ToRuntime(turn("31/12") as never, NOW);
    expect(b.ok).toBe(true);
    expect(b.contract.financial_read.queries.map((q: any) => q.metric)).toEqual(["balance"]);
  });

  it("a frase nomeia o mês quando a janela é um mês inteiro", () => {
    expect(netScope({ from: "2026-12-01", to: "2026-12-31" })).toBe("Em dezembro de 2026");
    expect(netScope({ from: "2026-08-01", to: "2026-10-31" })).toBe("No acumulado");
    expect(netResult(2500, 337.5, "Em dezembro de 2026")!.headline)
      .toBe("*Em dezembro de 2026, sobrou R$ 2.162,50* (receitas de R$ 2.500,00 menos gastos de R$ 337,50).");
  });

  it("ponta a ponta: duas leituras de dezembro, resposta com o que sobrou e gates aprovam", async () => {
    const b: any = bridgeTurnSpecV3ToRuntime(turn("dezembro") as never, NOW);
    const window = { from: "2026-12-01", to: "2026-12-31", label: "dezembro de 2026" };
    const compiled = compileFinancialReadFromTurn({ turn: b.contract, period: window, comparison_period: null });
    if (!compiled?.ir) throw new Error("compile");
    const calls: any[] = [];
    const out = await runSemanticTurn({
      text: "Quanto sobrou no saldo ao fechar dezembro?", acts: ["read_financial"] as never, constraints: { period: true, dimension: false, entity: false },
      period: window, comparison_period: null, periods: null, comparison_intent: false, combine: "net",
      topic_state: null, max_queries: 2, investigation_enabled: false, now: NOW,
      preservation_enforced: true, typical_monthly_enabled: true, authoritative_contract: true,
      generic_aggregate_enabled: true, failure_reply: "falha honesta",
    } as never, {
      compile: async () => compiled, loadOptions: async () => [], recordStage: () => {},
      runEngine: async (tool: string, args: any) => {
        calls.push({ tool, args });
        const total = args.metric === "income" ? 2500 : 337.5;
        return { ok: true, error: null, duration_ms: 1, result: {
          kind: "spending_report", metric: args.metric, group_by: "category", filters: {}, total_metric: total, totals: { [args.metric]: total },
          period: { from: args.from, to: args.to }, headline: `Total de R$ ${total.toLocaleString("pt-BR", { minimumFractionDigits: 2 })} nesse período.`,
          by_group: [], formula_version: "analyze_spending.test",
        } };
      },
    } as never);
    expect(calls.map((c) => [c.args.metric, c.args.from, c.args.to])).toEqual([["income", "2026-12-01", "2026-12-31"], ["expense", "2026-12-01", "2026-12-31"]]);
    const text = String(out.deterministic_text ?? "").replace(/\u00a0/g, " ");
    expect(text.split("\n")[0]).toBe("*Em dezembro de 2026, sobrou R$ 2.162,50* (receitas de R$ 2.500,00 menos gastos de R$ 337,50).");
    const fulfillment = verifyFinancialFulfillment({
      contract: buildFinancialReadContract({ turn: b.contract, requested: out.ir_v3!, grounded_reference: null } as never),
      preservation: out.preservation ?? null, grounding: (out as any).grounding ?? null,
    });
    expect(fulfillment.ok, JSON.stringify(fulfillment)).toBe(true);
  });
});
