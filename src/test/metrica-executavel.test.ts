// Rodadas de 29 e 30/12/2026: duas leituras falhavam com "ainda não consigo" por uma métrica que não aceita
// o recorte pedido (erros semantic_unsupported:unsupported_required_query e q1_health_operation_invalid).
import { describe, expect, it } from "vitest";
import { executableFinancialShape } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";

const cat = (value: string, source = "current_turn") => ({ field: "category", entity: { value, source, source_span: value } }) as never;

describe("métrica executável para o recorte pedido", () => {
  it("\"quanto ainda consigo gastar com Alimentação até o fim do mês\" vira a meta de gasto da categoria", () => {
    expect(executableFinancialShape({ metric: "spendable_amount", operation: "value", filters: [cat("Alimentação")], group_by: [] }))
      .toMatchObject({ metric: "goal_progress", operation: "value" });
  });

  it("categoria herdada da pergunta anterior não recorta o que sobra do mês (rodada de 31/12)", () => {
    expect(executableFinancialShape({ metric: "spendable_amount", operation: "value", filters: [cat("Educação", "memory")], group_by: [] }))
      .toEqual({ metric: "spendable_amount", operation: "value", filters: [] });
  });

  it("\"quanto posso gastar até o fim do mês\" sem categoria continua sendo o que sobra do mês", () => {
    expect(executableFinancialShape({ metric: "spendable_amount", operation: "value", filters: [], group_by: [] }))
      .toMatchObject({ metric: "spendable_amount", operation: "value" });
  });

  it("\"como estou comparado com o mesmo período do mês anterior\" compara o gasto", () => {
    expect(executableFinancialShape({ metric: "financial_health", operation: "compare", filters: [], group_by: [] }))
      .toMatchObject({ metric: "expense_amount", operation: "compare" });
  });

  it("saúde financeira com tendência ou explicação vira o veredito", () => {
    expect(executableFinancialShape({ metric: "financial_health", operation: "trend", filters: [], group_by: [] }).operation).toBe("value");
    expect(executableFinancialShape({ metric: "financial_health", operation: "explain", filters: [], group_by: [] }).operation).toBe("value");
  });

  it("o resto não muda", () => {
    expect(executableFinancialShape({ metric: "expense_amount", operation: "sum", filters: [cat("Mercado")], group_by: [] }))
      .toMatchObject({ metric: "expense_amount", operation: "sum" });
  });
});

describe("ponte do intérprete", () => {
  it("spendable_amount + Alimentação chega à execução como meta de gasto de Alimentação", () => {
    const turn = {
      version: "nino_turn_spec.v3", kind: "task", act: "new_request", response_intent: "execute",
      canonical_request: "Quanto eu ainda consigo gastar com Alimentação até o fim do mês", inherit_topic: false, references: [],
      tasks: [{ kind: "financial_query", family: "financial.query", metric: "spendable_amount", operation: "value", group_by: [], filters: [cat("Alimentação")], periods: [], limit: null, comparison: null }],
    } as never;
    const b = bridgeTurnSpecV3ToRuntime(turn, new Date("2026-12-30T10:00:00Z"));
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b.contract.financial_read?.queries[0]).toMatchObject({ metric: "goal_progress", operation: "value", filters: [{ field: "category", op: "eq", value: "Alimentação" }] });
  });
});

describe("ponte: categoria herdada no que sobra do mês", () => {
  it("sem filtro nem categoria em foco", () => {
    const turn = {
      version: "nino_turn_spec.v3", kind: "task", act: "follow_up", response_intent: "execute",
      canonical_request: "Quanto eu ainda posso gastar até o fim do mês", inherit_topic: true, references: [],
      tasks: [{ kind: "financial_query", family: "financial.query", metric: "spendable_amount", operation: "value", group_by: [], filters: [cat("Educação", "memory")], periods: [], limit: null, comparison: null }],
    } as never;
    const b = bridgeTurnSpecV3ToRuntime(turn, new Date("2026-12-31T10:00:00Z"));
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b.contract.financial_read?.queries[0]).toMatchObject({ metric: "spendable_amount", filters: [] });
    expect(b.contract.focus.category).toBeNull();
  });
});
