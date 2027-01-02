import { describe, expect, it } from "vitest";
import { executedWindows, verifyRequestedPeriodsExecuted } from "../../supabase/functions/_shared/agent/core/RequestedPeriodGate.ts";
import { splitScore } from "../../supabase/functions/_shared/synthetic/score.mjs";
import { buildPlan, coveragePlan, refDate } from "../../supabase/functions/_shared/synthetic/plan.mjs";

const today = "2027-01-02";
const dezembro = { from: "2026-12-01", to: "2026-12-31" };
const janeiro = { from: "2027-01-01", to: "2027-01-31" };
const ok = (tool_name: string, args: Record<string, unknown> = {}, result: unknown = {}) => ({ tool_name, args, result, ok: true });

describe("período pedido precisa ser lido por alguma chamada (nino_requested_period_gate.v1)", () => {
  it("'fechei dezembro' respondido com o saldo de hoje é barrado", () => {
    const v = verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [dezembro] }, tool_calls: [ok("get_financial_snapshot")], today });
    expect(v).toHaveLength(1);
    expect(v[0].code).toBe("requested_period_not_executed");
    expect(v[0].detail).toContain("2026-12-01..2026-12-31");
  });

  it("'esse mês' com o saldo de hoje passa", () => {
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [janeiro] }, tool_calls: [ok("get_financial_snapshot")], today })).toEqual([]);
  });

  it("ferramenta que leu o período nos argumentos ou no resultado passa", () => {
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [dezembro] }, tool_calls: [ok("analyze_spending", { from: "2026-12-01", to: "2026-12-31" })], today })).toEqual([]);
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [dezembro] }, tool_calls: [ok("period_flow", {}, { period: { from: "2026-12-01", to: "2026-12-31" } })], today })).toEqual([]);
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [dezembro] }, tool_calls: [ok("get_card_invoice", { month: "2026-12" })], today })).toEqual([]);
  });

  it("ferramenta que leu OUTRO período é barrada", () => {
    const v = verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [dezembro] }, tool_calls: [ok("analyze_spending", { from: "2027-01-01", to: "2027-01-02" })], today });
    expect(v).toHaveLength(1);
  });

  it("comparação: os dois meses pedidos precisam ter sido lidos", () => {
    const novembro = { from: "2026-11-01", to: "2026-11-30" };
    const calls = [ok("compare_periods", { period_a: novembro, period_b: dezembro })];
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [novembro, dezembro] }, tool_calls: calls, today })).toEqual([]);
    const onlyOne = [ok("compare_periods", { period_a: dezembro, period_b: janeiro })];
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [novembro, dezembro] }, tool_calls: onlyOne, today })).toHaveLength(1);
  });

  it("sem período pedido, sem chamada bem-sucedida ou com ferramenta sem janela conhecida: não julga", () => {
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [] }, tool_calls: [ok("get_financial_snapshot")], today })).toEqual([]);
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [dezembro] }, tool_calls: [{ tool_name: "get_financial_snapshot", ok: false }], today })).toEqual([]);
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [dezembro] }, tool_calls: [ok("get_goal_strategy", { goal: "Viagem" })], today })).toEqual([]);
    expect(executedWindows(ok("get_goal_strategy"), today)).toBeNull();
  });

  it("'quanto posso gastar até o fim do mês' lê de hoje ao fim do mês", () => {
    expect(executedWindows(ok("get_spendable_until_month_end"), today)).toEqual([{ from: "2027-01-02", to: "2027-01-31" }]);
    expect(verifyRequestedPeriodsExecuted({ contract: { semantic_periods: [janeiro] }, tool_calls: [ok("get_spendable_until_month_end")], today })).toEqual([]);
  });
});

describe("nota separada das perguntas conhecidas e novas (split_score.v1)", () => {
  it("separa X- das fixas e conta acerto em todas as repetições", () => {
    const row = (scenario_id: string, rep: number, verdict: string) => ({ scenario_id, persona_id: "p", style: "neutro", rep, verdict });
    const s = splitScore([
      row("H03", 1, "CORRECT"), row("H03", 2, "CORRECT"), row("H03", 3, "WRONG"),
      row("Q01", 1, "CORRECT"), row("Q01", 2, "CORRECT"), row("Q01", 3, "CORRECT"),
      row("X-1", 1, "MISS"), row("X-1", 2, "CORRECT"), row("X-1", 3, "CORRECT"),
      row("X-2", 1, "INFRA"),
    ]);
    expect(s.fixas).toMatchObject({ rows: 6, ok: 5, questions: 2, all_reps_ok: 1, pass_all_rate: 0.5 });
    expect(s.novas).toMatchObject({ rows: 3, ok: 2, questions: 1, all_reps_ok: 0, pass_all_rate: 0 });
  });
});

describe("rodada por cobertura com repetições", () => {
  it("a mesma pergunta roda junta todas as vezes e sample conta perguntas", () => {
    const ref = refDate("2027-01-02");
    const plan = buildPlan({ styles: "all", reps: 3 }, ref);
    const out = coveragePlan(plan, { sample: 10, seed: 5 });
    expect(out).toHaveLength(30);
    const byCase = new Map<string, number[]>();
    for (const d of out) { const k = `${d.persona_id}|${d.scenario_id}|${d.style}`; byCase.set(k, [...(byCase.get(k) ?? []), d.rep]); }
    expect(byCase.size).toBe(10);
    for (const reps of byCase.values()) expect(reps).toEqual([1, 2, 3]);
  });

  it("com uma repetição o tamanho não muda", () => {
    const ref = refDate("2027-01-02");
    expect(coveragePlan(buildPlan({ styles: "all", reps: 1 }, ref), { sample: 40, seed: 5 })).toHaveLength(40);
  });
});
