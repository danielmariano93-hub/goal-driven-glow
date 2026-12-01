/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures de pipeline com dependências parciais */
// Fase 3, ponta a ponta: "média por mês de agosto a outubro" percorre contrato → IR → um total por mês →
// calculadora → resposta → gates. A média abre a resposta e passa no gate de cumprimento.
import { describe, expect, it } from "vitest";
import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import { compileFinancialReadFromTurn } from "../../supabase/functions/_shared/agent/core/TurnContractFinancialAdapter";
import { runSemanticTurn } from "../../supabase/functions/_shared/agent/core/SemanticTurnPipeline";
import { buildFinancialReadContract } from "../../supabase/functions/_shared/agent/core/FinancialReadContract";
import { verifyFinancialFulfillment } from "../../supabase/functions/_shared/agent/core/ContractFulfillmentGate";
import { splitWholeMonths } from "../../supabase/functions/_shared/agent/core/PeriodCalculator";

const NOW = new Date("2026-11-30T15:00:00-03:00");
const s = (value: string) => ({ value, source: "current_turn" as const, source_span: value });

let n = 0;
const tx = (amount: number, date: string) => ({
  id: `t${++n}`, account_id: "acc1", category_id: "cat-merc", type: "expense", status: "confirmed",
  amount, occurred_at: date, description: "MERCADO", payment_method: "pix", credit_card_id: null,
  movement_kind: "transaction", competence_date: null, refund_of_transaction_id: null,
} as any);
const ROWS = [tx(3775.8, "2026-08-10"), tx(3610.38, "2026-09-10"), tx(3333.32, "2026-10-10")];

function fakeSb(rows: any[]) {
  const tables: Record<string, any[]> = {
    transactions: rows, credit_cards: [], accounts: [{ id: "acc1", name: "Conta" }],
    categories: [{ id: "cat-merc", name: "Mercado", user_id: null, type: "expense" }], merchant_aliases: [],
  };
  return {
    from: (table: string) => {
      const data = tables[table] ?? [];
      const filters: Array<(r: any) => boolean> = [];
      const q: any = {
        select: () => q, eq: () => q, order: () => q, in: () => q, or: () => q, is: () => q,
        gte: (c: string, v: string) => { filters.push((r) => r[c] == null || r[c] >= v); return q; },
        lte: (c: string, v: string) => { filters.push((r) => r[c] == null || r[c] <= v); return q; },
        range: (a: number, b: number) => Promise.resolve({ data: data.filter((r) => filters.every((f) => f(r))).slice(a, b + 1), error: null }),
        then: (res: any) => Promise.resolve({ data: data.filter((r) => filters.every((f) => f(r))), error: null }).then(res),
      };
      return q;
    },
  };
}

async function run(combine: "sum" | "average", periods: string[], text: string) {
  const turn = {
    version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
    canonical_request: text, inherit_topic: false, references: [],
    tasks: [{ kind: "financial_query", family: "financial.query", metric: "expense_amount", operation: "value",
      group_by: [], filters: [], periods: periods.map(s), limit: null, comparison: null, combine }],
  };
  const bridged = bridgeTurnSpecV3ToRuntime(turn as never, NOW);
  if (!bridged.ok) throw new Error(`bridge_failed:${bridged.errors}`);
  let contract = bridged.contract;
  let windows = (contract.focus.period_expressions ?? []).map((e) => { const [from, to] = e.split(".."); return { from, to, label: e }; });
  // Mesmo passo do AgentCoreV2: média de UM período de vários meses vira os meses.
  if (combine === "average" && windows.length === 1) {
    const months = splitWholeMonths(windows[0]);
    if (months) {
      windows = months.map((m) => ({ ...m, label: m.label! }));
      contract = { ...contract, focus: { ...contract.focus, period_expressions: months.map((m) => `${m.from}..${m.to}`) } };
    }
  }
  const base = windows[0];
  const compiled = compileFinancialReadFromTurn({ turn: contract, period: { from: base.from, to: base.to, label: base.label }, comparison_period: null });
  if (!compiled?.ir) throw new Error("compile_failed");
  const calls: any[] = [];
  const out = await runSemanticTurn({
    text, acts: ["read_financial"] as never, constraints: { period: true, dimension: false, entity: false },
    period: { from: base.from, to: base.to, label: base.label }, comparison_period: null,
    periods: windows.length >= 2 ? windows : null, comparison_intent: false, combine,
    topic_state: null, max_queries: 1, investigation_enabled: false, now: NOW,
    preservation_enforced: true, typical_monthly_enabled: true, authoritative_contract: true,
    generic_aggregate_enabled: true, failure_reply: "falha honesta",
  } as never, {
    compile: async () => compiled, loadOptions: async () => [], recordStage: () => {},
    runEngine: async (tool: string, args: any) => {
      calls.push({ tool, args });
      // Motor simulado no formato de analyze_spending: total da janela pedida.
      const total = Math.round(ROWS.filter((r) => r.occurred_at >= args.from && r.occurred_at <= args.to).reduce((a, r) => a + r.amount, 0) * 100) / 100;
      const money = `R$ ${total.toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
      return { ok: true, error: null, duration_ms: 1, result: {
        kind: "spending_report", metric: "expense", group_by: "category", filters: {}, total_metric: total, totals: { expense: total }, period: { from: args.from, to: args.to },
        headline: `Você gastou ${money} nesse período.`, by_group: [{ key: "Mercado", label: "Mercado", amount: total, share: 1 }],
        formula_version: "analyze_spending.test",
      } };
    },
  } as never);
  const fulfillment = verifyFinancialFulfillment({
    contract: buildFinancialReadContract({ turn: contract, requested: out.ir_v3!, grounded_reference: null } as never),
    preservation: out.preservation ?? null, grounding: (out as any).grounding ?? null,
  });
  return { out, fulfillment, calls, text: String(out.deterministic_text ?? "").replace(/ /g, " ") };
}

describe("calculadora ponta a ponta", () => {
  it("média por mês de agosto a outubro (um período) abre com a média e passa nos gates", async () => {
    const { text, fulfillment, calls } = await run("average", ["de agosto a outubro"], "média de gasto por mês de agosto a outubro");
    expect(calls).toHaveLength(3);
    expect(text.split("\n")[0]).toBe("*Média por mês: R$ 3.573,17* (total de R$ 10.719,50 em 3 meses).");
    expect(fulfillment.ok, JSON.stringify(fulfillment)).toBe(true);
  });
  it("soma de três meses nomeados, sem a palavra 'somando'", async () => {
    const { text, fulfillment } = await run("sum", ["agosto", "setembro", "outubro"], "considerando agosto, setembro e outubro, quanto eu gastei?");
    expect(text).toContain("Somando os três períodos: R$ 10.719,50");
    expect(fulfillment.ok, JSON.stringify(fulfillment)).toBe(true);
  });
});

describe("sobrou ou faltou ponta a ponta (H08)", () => {
  it("receitas e gastos da MESMA janela de agosto a outubro, conta pelo código, gates aprovam", async () => {
    const INCOME = [{ amount: 5200, occurred_at: "2026-08-05" }, { amount: 5200, occurred_at: "2026-09-05" }, { amount: 5200, occurred_at: "2026-10-05" }];
    const turn = {
      version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
      canonical_request: "de agosto a outubro, no acumulado, sobrou ou faltou dinheiro?", inherit_topic: false, references: [],
      tasks: [{ kind: "financial_query", family: "financial.query", metric: "balance", operation: "value", group_by: [], filters: [],
        periods: [s("agosto"), s("setembro"), s("outubro")], limit: null, comparison: null, combine: "sum" }],
    };
    const bridged = bridgeTurnSpecV3ToRuntime(turn as never, NOW);
    if (!bridged.ok) throw new Error("bridge");
    // Mesmo passo do AgentCoreV2: meses contíguos viram uma janela só.
    const window = { from: "2026-08-01", to: "2026-10-31", label: "agosto a outubro" };
    const contract = { ...bridged.contract, focus: { ...bridged.contract.focus, period_expressions: [`${window.from}..${window.to}`] } };
    const compiled = compileFinancialReadFromTurn({ turn: contract, period: window, comparison_period: null });
    if (!compiled?.ir) throw new Error("compile");
    const calls: any[] = [];
    const out = await runSemanticTurn({
      text: turn.canonical_request, acts: ["read_financial"] as never, constraints: { period: true, dimension: false, entity: false },
      period: window, comparison_period: null, periods: null, comparison_intent: false, combine: "net",
      topic_state: null, max_queries: 2, investigation_enabled: false, now: NOW,
      preservation_enforced: true, typical_monthly_enabled: true, authoritative_contract: true,
      generic_aggregate_enabled: true, failure_reply: "falha honesta",
    } as never, {
      compile: async () => compiled, loadOptions: async () => [], recordStage: () => {},
      runEngine: async (tool: string, args: any) => {
        calls.push({ tool, args });
        const rows = args.metric === "income" ? INCOME : ROWS;
        const total = Math.round(rows.filter((r: any) => r.occurred_at >= args.from && r.occurred_at <= args.to).reduce((a: number, r: any) => a + r.amount, 0) * 100) / 100;
        const word = args.metric === "income" ? "recebeu" : "gastou";
        return { ok: true, error: null, duration_ms: 1, result: {
          kind: "spending_report", metric: args.metric, group_by: "category", filters: {}, total_metric: total, totals: { [args.metric]: total },
          period: { from: args.from, to: args.to }, headline: `Você ${word} R$ ${total.toLocaleString("pt-BR", { minimumFractionDigits: 2 })} nesse período.`,
          by_group: [], formula_version: "analyze_spending.test",
        } };
      },
    } as never);
    expect(calls.map((c) => [c.args.metric, c.args.from, c.args.to])).toEqual([["income", "2026-08-01", "2026-10-31"], ["expense", "2026-08-01", "2026-10-31"]]);
    const text = String(out.deterministic_text ?? "").replace(/\u00a0/g, " ");
    expect(text.split("\n")[0]).toBe("*No acumulado, sobrou R$ 4.880,50* (receitas de R$ 15.600,00 menos gastos de R$ 10.719,50).");
    const fulfillment = verifyFinancialFulfillment({
      contract: buildFinancialReadContract({ turn: contract, requested: out.ir_v3!, grounded_reference: null } as never),
      preservation: out.preservation ?? null, grounding: (out as any).grounding ?? null,
    });
    expect(fulfillment.ok, JSON.stringify(fulfillment)).toBe(true);
  });
});
