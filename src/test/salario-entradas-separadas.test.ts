// Rodadas de 28 a 31/12/2026 (A02, persona com salário adiantado): "meu salário já caiu?" respondia o total do
// mês (R$ 12.400) e dizia que o salário "chegou em duas parcelas", quando eram o salário de dezembro (05/12) e o
// de janeiro pago adiantado (27/12). Agora as entradas da categoria saem uma a uma, a mais recente primeiro.
import { describe, expect, it, vi } from "vitest";
import { capabilityFromFinancialIR } from "../../supabase/functions/_shared/agent/core/IRCapabilityAdapter";
import { semanticBlockText } from "../../supabase/functions/_shared/agent/core/SemanticAnswerFormatter";
import { normalizeToV3 } from "../../supabase/functions/_shared/agent/core/FinancialIRv3";
import { executedIRFrom } from "../../supabase/functions/_shared/agent/core/ExecutedIRBridge";
import { requestedSubsumesExecuted } from "../../supabase/functions/_shared/agent/core/SemanticPreservation";

const rows: Array<Record<string, unknown>> = [
  { id: "1", type: "income", status: "confirmed", amount: 6200, occurred_at: "2026-12-05", competence_date: "2026-12-05", description: "Salário", category_id: "s", movement_kind: "transaction" },
  { id: "2", type: "income", status: "confirmed", amount: 6200, occurred_at: "2026-12-27", competence_date: "2026-12-27", description: "TED Salário EMPRESA SA", category_id: "s", movement_kind: "transaction" },
  { id: "3", type: "expense", status: "confirmed", amount: 500, occurred_at: "2026-12-06", competence_date: "2026-12-06", description: "Mercado", category_id: "m", movement_kind: "transaction", payment_method: "account" },
];
vi.mock("../../supabase/functions/_shared/agent/core/handlers/TransactionWindowLoader.ts", () => ({ loadTransactionsForCompetenceWindow: async () => rows }));
vi.mock("../../supabase/functions/_shared/finance-core/ninoClock.ts", async (orig) => ({ ...(await orig<Record<string, unknown>>()), today: () => "2026-12-30" }));
import { list_period_transactions } from "../../supabase/functions/_shared/agent/transactionListTool";

const sb = { from: () => { const q: any = { select: () => q, or: () => q, then: (r: any) => r({ data: [{ id: "s", name: "Salário" }, { id: "m", name: "Mercado" }], error: null }) }; return q; } } as never;
const ctx = { sb, user_id: "u1", conversation_id: "c" } as never;

const ir = (filters: unknown[], metric = "income_amount", group_by: string[] = []) => ({
  version: "financial_query_ir.v2", intent: "lookup",
  queries: [{ id: "q1", metric, operation: "value", filters, group_by, limit: null, depends_on: [] }],
  period: { from: "2026-12-01", to: "2026-12-30", label: "dezembro" }, comparison_period: null, assumptions: [], needs_clarification: [], completeness_targets: [], source: "llm", unsupported_reason: null,
}) as any;

describe("entradas de salário uma a uma", () => {
  it("renda de UMA categoria vira a lista de entradas do período", () => {
    const cap = capabilityFromFinancialIR(ir([{ field: "category", op: "eq", value: "Salário" }]));
    expect(cap.mapped_tools).toEqual(["list_period_transactions"]);
    expect(cap.capability?.tool_args).toEqual({ from: "2026-12-01", to: "2026-12-30", category: "Salário", kind: "income" });
  });

  it("renda sem categoria, renda por categoria e gasto por categoria não mudam", () => {
    expect(capabilityFromFinancialIR(ir([])).mapped_tools).not.toContain("list_period_transactions");
    expect(capabilityFromFinancialIR(ir([], "income_amount", ["category"])).mapped_tools).not.toContain("list_period_transactions");
    expect(capabilityFromFinancialIR(ir([{ field: "category", op: "eq", value: "Mercado" }], "expense_amount")).mapped_tools).not.toContain("list_period_transactions");
  });

  it("a resposta mostra cada salário com a data, o mais recente primeiro, e o total", async () => {
    const out = await list_period_transactions(ctx, { from: "2026-12-01", to: "2026-12-30", category: "Salário", kind: "income" });
    const r = (out as any).result;
    const text = semanticBlockText("list_period_transactions", r)!;
    expect(text).toMatch(/2 entradas em 01\/12 a 30\/12, somando \*R\$\s12\.400,00\*/);
    expect(text.indexOf("27/12")).toBeLessThan(text.indexOf("05/12"));
    expect(text).toMatch(/27\/12 · TED Salário EMPRESA SA \(Salário\): \*R\$\s6\.200,00\*/);
    expect(text).not.toMatch(/parcela/i);
  });

  it("a execução é reconhecida como a leitura de renda pedida (com a categoria)", async () => {
    const requested = normalizeToV3(ir([{ field: "category", op: "eq", value: "Salário" }]), { today: "2026-12-30" }).queries[0];
    const out = await list_period_transactions(ctx, { from: "2026-12-01", to: "2026-12-30", category: "Salário", kind: "income" });
    const executed = executedIRFrom(requested, (out as any).result);
    expect(executed).toMatchObject({ metric: "income_amount", filters: [{ field: "category", op: "eq", value: "Salário" }], time: { from: "2026-12-01", to: "2026-12-30" } });
    expect(requestedSubsumesExecuted(requested, executed!).compatible).toBe(true);
  });

  it("categoria que não existe não é declarada como aplicada", async () => {
    const requested = normalizeToV3(ir([{ field: "category", op: "eq", value: "Bônus" }]), { today: "2026-12-30" }).queries[0];
    const out = await list_period_transactions(ctx, { from: "2026-12-01", to: "2026-12-30", category: "Bônus", kind: "income" });
    const executed = executedIRFrom(requested, (out as any).result);
    expect(executed?.filters).toEqual([]);
    expect(requestedSubsumesExecuted(requested, executed!).compatible).toBe(false);
  });
});
