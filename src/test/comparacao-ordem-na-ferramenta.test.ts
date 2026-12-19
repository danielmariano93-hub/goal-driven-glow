import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyExecutedFinancialScopes } from "../../supabase/functions/_shared/agent/core/ExecutionScopeGate";
import type { FinancialReadContractV4 } from "../../supabase/functions/_shared/agent/core/FinancialReadContract";

// Caso da bateria (X-ea8297e0, 19/12): a IA chamou compare_periods com dezembro em period_a e novembro em
// period_b, e a resposta dizia "seus gastos diminuíram de dezembro para novembro".
const dez = { from: "2026-12-01", to: "2026-12-18" };
const nov = { from: "2026-11-01", to: "2026-11-18" };
const contract = {
  version: "financial_read_contract.v4",
  source_turn_version: "conversation_turn_contract.v2",
  domain: "financial_read",
  requested: {
    version: "financial_query_ir.v3", intent: "analyze", period: dez, comparison_period: nov,
    queries: [{ legacy_operation: "compare", metric: "expense_amount", group_by: [], filters: [], time: dez }],
  },
  semantic_request: null, semantic_periods: [],
  slots: { intent: "resolved", reference: "not_applicable", time: "resolved", entity: "not_applicable" },
  grounded_reference: null,
} as unknown as FinancialReadContractV4;

describe("compare_periods: base é sempre o período mais antigo", () => {
  it("a ferramenta ordena os períodos antes de calcular", () => {
    const src = readFileSync("supabase/functions/_shared/agent/tools.ts", "utf8");
    const body = src.slice(src.indexOf("export async function compare_periods"), src.indexOf("export async function compare_to_monthly_average"));
    expect(body).toContain("chronologicalComparisonPair([");
    expect(body.indexOf("chronologicalComparisonPair([")).toBeLessThan(body.indexOf("merchantPeriodComparison("));
    expect(body.indexOf("chronologicalComparisonPair([")).toBeLessThan(body.indexOf("computeCompare("));
  });

  it("a trava aceita o resultado reordenado quando a chamada veio invertida", () => {
    const call = { tool_name: "compare_periods", ok: true, args: { period_a: dez, period_b: nov }, result: { period_a: nov, period_b: dez } };
    expect(verifyExecutedFinancialScopes(contract, [call])).toEqual([]);
  });

  it("a trava continua barrando um resultado com janela diferente da executada", () => {
    const outra = { from: "2026-10-01", to: "2026-10-18" };
    const call = { tool_name: "compare_periods", ok: true, args: { period_a: dez, period_b: nov }, result: { period_a: outra, period_b: dez } };
    expect(verifyExecutedFinancialScopes(contract, [call])[0].code).toBe("comparison_result_window_mismatch");
  });
});
