import { describe, expect, it } from "vitest";
import { combinePeriodTotals, isWholeMonth, mergeContiguous, netResult, splitWholeMonths, wantsPeriodAverage } from "../../supabase/functions/_shared/agent/core/PeriodCalculator";
import { multiPeriodText, periodCombineResult } from "../../supabase/functions/_shared/agent/core/MultiPeriodAnswer";
import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import { normalizeSemanticInterpreterV3Output } from "../../supabase/functions/_shared/agent/v3/SemanticInterpreterV3";
import { validateTurnSpecV3, type TurnSpecV3 } from "../../supabase/functions/_shared/agent/v3/TurnSpecV3";
import { normalizeConversationTurnContract } from "../../supabase/functions/_shared/agent/core/ConversationTurnContract";

const NOW = new Date("2026-11-30T15:00:00-03:00");
const sourced = (value: string) => ({ value, source: "current_turn" as const, source_span: value });

describe("calculadora de períodos", () => {
  it("soma e média com o passo a passo, em centavos", () => {
    expect(combinePeriodTotals([3775.8, 3610.38, 3333.32], "sum")).toMatchObject({ value: 10719.5, total: 10719.5, count: 3 });
    const avg = combinePeriodTotals([3775.8, 3610.38, 3333.32], "average")!;
    expect(avg).toMatchObject({ value: 3573.17, total: 10719.5, count: 3 });
    expect(avg.steps).toContain("÷ 3");
  });
  it("nunca faz conta parcial: falta um total = sem resultado", () => {
    expect(combinePeriodTotals([100, null, 50], "sum")).toBeNull();
    expect(combinePeriodTotals([100], "average")).toBeNull();
  });
  it("mês zerado entra na média (agosto e setembro sem gasto)", () => {
    expect(combinePeriodTotals([0, 0, 337.5], "average")!.value).toBe(112.5);
  });
  it("divide 'de agosto a outubro' em meses inteiros; período parcial não divide", () => {
    expect(splitWholeMonths({ from: "2026-08-01", to: "2026-10-31" })!.map((m) => `${m.from}..${m.to}`))
      .toEqual(["2026-08-01..2026-08-31", "2026-09-01..2026-09-30", "2026-10-01..2026-10-31"]);
    expect(splitWholeMonths({ from: "2025-12-01", to: "2026-02-28" })!.map((m) => m.label)).toEqual(["dezembro de 2025", "janeiro de 2026", "fevereiro de 2026"]);
    expect(splitWholeMonths({ from: "2026-08-01", to: "2026-10-15" })).toBeNull();
    expect(splitWholeMonths({ from: "2026-10-01", to: "2026-10-31" })).toBeNull();
    expect(isWholeMonth("2028-02-01", "2028-02-29")).toBe(true);
    expect(isWholeMonth("2026-11-01", "2026-11-15")).toBe(false);
  });
  it("reconhece pedido de média no texto (fallback)", () => {
    expect(wantsPeriodAverage("qual foi minha média de gasto por mês entre agosto e outubro?")).toBe(true);
    expect(wantsPeriodAverage("quanto gastei em agosto?")).toBe(false);
  });
});

describe("resposta multi-período com a conta", () => {
  const ok = (id: string, total: number) => ({ query_id: id, engine: "x", status: "ok", result: { total_metric: total, metric: "expense", headline: `Você gastou R$ ${total} nesse período.` } });
  const args = {
    outcomes: [ok("q@p0", 3775.8), ok("q@p1", 3610.38), ok("q@p2", 3333.32)],
    labels: { "q@p0": "agosto de 2026", "q@p1": "setembro de 2026", "q@p2": "outubro de 2026" },
    periodOrder: ["agosto de 2026", "setembro de 2026", "outubro de 2026"],
    comparison_intent: false,
  };
  it("média abre a resposta, com o total e os meses abaixo", () => {
    const text = multiPeriodText({ ...args, combine: "average", monthly: true })!;
    expect(text.split("\n")[0]).toBe("*Média por mês: R$ 3.573,17* (total de R$ 10.719,50 em 3 meses).");
    expect(text).toContain("Agosto de 2026");
  });
  it("soma pedida pelo interpretador aparece mesmo sem a palavra 'somando'", () => {
    const text = multiPeriodText({ ...args, combine: "sum" })!;
    expect(text).toContain("Somando os três períodos: R$ 10.719,50");
  });
  it("comparação nunca ganha soma nem média", () => {
    const two = { ...args, outcomes: args.outcomes.slice(0, 2), periodOrder: args.periodOrder.slice(0, 2), comparison_intent: true };
    const text = multiPeriodText({ ...two, combine: "average" })!;
    expect(text).not.toContain("Média");
  });
  it("o valor da conta sai dos mesmos totais", () => {
    expect(periodCombineResult(args, "average")!.value).toBe(3573.17);
  });
});

describe("combine flui do interpretador ao contrato", () => {
  const turn = (combine: "sum" | "average" | null, periods: string[], operation: any = "value", group_by: any[] = []): TurnSpecV3 => ({
    version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
    canonical_request: "média de gasto por mês de agosto a outubro", inherit_topic: false, references: [],
    tasks: [{ kind: "financial_query", family: "financial.query", metric: "expense_amount", operation, group_by, filters: [], periods: periods.map(sourced), limit: null, comparison: null, combine }],
  });
  it("interpretador aceita combine e ignora valor desconhecido", () => {
    const raw = (combine: unknown) => ({
      version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request", canonical_request: "x", inherit_topic: false, references: [],
      direct_reply: null, clarification_question: null,
      tasks: [{ kind: "financial_query", goal: null, advisory: null, write: null, financial: { metric: "expense_amount", operation: "sum", group_by: [], filters: [], periods: [{ value: "agosto", source: "current_turn", source_span: "agosto", spec: null }], limit: null, comparison: null, unavailable_dimension: null, combine } }],
    });
    const a = normalizeSemanticInterpreterV3Output(raw("average")) as any;
    expect(a?.tasks?.[0]?.combine).toBe("average");
    const b = normalizeSemanticInterpreterV3Output(raw("mediana")) as any;
    expect(b?.tasks?.[0]?.combine ?? null).toBeNull();
  });
  it("validação recusa combine com comparação", () => {
    const t = turn("sum", ["outubro", "setembro"], "compare");
    (t as any).tasks[0].comparison = { direction: "any", baseline: { kind: "period", period: sourced("setembro") }, target: sourced("outubro") };
    expect(validateTurnSpecV3(t).errors ?? validateTurnSpecV3(t)).toEqual(expect.arrayContaining(["task_0_combine_with_compare"]));
  });
  it("bridge: média com série mensal vira um total por período + combine", () => {
    const result = bridgeTurnSpecV3ToRuntime(turn("average", ["agosto", "setembro", "outubro"], "trend", ["month"]), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.contract.financial_read?.queries[0]).toMatchObject({ operation: "sum", group_by: [], combine: "average" });
    expect(result.contract.focus.period_expressions).toEqual(["2026-08-01..2026-08-31", "2026-09-01..2026-09-30", "2026-10-01..2026-10-31"]);
  });
  it("sem combine nada muda no contrato", () => {
    const result = bridgeTurnSpecV3ToRuntime(turn(null, ["agosto"]), NOW);
    expect(result.ok && "combine" in (result.contract.financial_read?.queries[0] ?? {})).toBe(false);
  });
  it("contrato normalizado preserva combine", () => {
    const result = bridgeTurnSpecV3ToRuntime(turn("sum", ["agosto", "setembro"]), NOW);
    if (!result.ok) throw new Error("bridge");
    const again = normalizeConversationTurnContract(JSON.parse(JSON.stringify(result.contract)));
    expect(again?.financial_read?.queries[0].combine).toBe("sum");
  });
});

describe("sobrou ou faltou no acumulado (H08)", () => {
  it("resultado = receitas − gastos, com o sentido certo", () => {
    expect(netResult(15600, 8242.47)!.headline).toBe("*No acumulado, sobrou R$ 7.357,53* (receitas de R$ 15.600,00 menos gastos de R$ 8.242,47).");
    expect(netResult(8400, 13435.65)!.headline).toContain("faltou R$ 5.035,65");
    expect(netResult(null, 100)).toBeNull();
  });
  it("junta meses contíguos numa janela; com buraco não junta", () => {
    const m = (from: string, to: string) => ({ from, to });
    expect(mergeContiguous([m("2026-09-01", "2026-09-30"), m("2026-08-01", "2026-08-31"), m("2026-10-01", "2026-10-31")])).toEqual({ from: "2026-08-01", to: "2026-10-31" });
    expect(mergeContiguous([m("2026-08-01", "2026-08-31"), m("2026-10-01", "2026-10-31")])).toBeNull();
  });
  it("bridge: saldo acumulado vira receitas + gastos do mesmo período (nunca o retrato do mês atual)", () => {
    const t = {
      version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
      canonical_request: "de agosto a outubro, no acumulado, sobrou ou faltou?", inherit_topic: false, references: [],
      tasks: [{ kind: "financial_query", family: "financial.query", metric: "balance", operation: "value", group_by: [], filters: [], periods: [sourced("agosto"), sourced("setembro"), sourced("outubro")], limit: null, comparison: null, combine: "sum" }],
    } as never;
    const result = bridgeTurnSpecV3ToRuntime(t, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.contract.financial_read?.queries.map((q) => [q.metric, q.operation, q.combine])).toEqual([
      ["income_amount", "sum", "net"], ["expense_amount", "sum", "net"],
    ]);
  });
});
