// "Qual dívida eu devo pagar primeiro?" recebia a frase genérica do conselho do dia
// ("Proteger o que já está funcionando...") sem escolher dívida nenhuma. Agora é uma
// leitura dos dados: atraso primeiro, depois juros mais caros, depois menor saldo,
// com o motivo de cada posição.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { computeDebtPayoffOrder } from "../lib/engine/debtPayoffOrder";
import { semanticBlockText } from "../../supabase/functions/_shared/agent/core/SemanticAnswerFormatter";
import { mappingForQuery } from "../../supabase/functions/_shared/agent/core/IRCapabilityAdapter";
import { deterministicConversationFastPath } from "../../supabase/functions/_shared/agent/core/DeterministicConversationFastPath";
import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import { compileFinancialReadFromTurn } from "../../supabase/functions/_shared/agent/core/TurnContractFinancialAdapter";
import { runSemanticTurn } from "../../supabase/functions/_shared/agent/core/SemanticTurnPipeline";

const plain = (t: string) => t.replace(/\u00a0/g, " ");
const debt = (over: Record<string, unknown>) => ({
  name: "Dívida", situation: "em_dia", outstanding_balance: 1000, installment_amount: 100,
  overdue_amount: 0, days_overdue: null, interest_rate_pct: null, interest_rate_period: null, kind: null, ...over,
}) as any;

describe("ordem para quitar dívidas", () => {
  it("parcela em atraso vem antes, a mais antiga primeiro", () => {
    const order = computeDebtPayoffOrder([
      debt({ name: "Cartão", interest_rate_pct: 12, interest_rate_period: "mes" }),
      debt({ name: "Moto", situation: "em_atraso", overdue_amount: 620, days_overdue: 4 }),
      debt({ name: "Empréstimo", situation: "em_atraso", overdue_amount: 450, days_overdue: 9 }),
    ]);
    expect(order.items.map((i) => i.name)).toEqual(["Empréstimo", "Moto", "Cartão"]);
    expect(order.first_basis).toBe("atraso");
  });

  it("sem atraso, ganham os juros mais caros; taxa ao ano vira taxa ao mês", () => {
    const order = computeDebtPayoffOrder([
      debt({ name: "Consignado", interest_rate_pct: 1.8, interest_rate_period: "mes", outstanding_balance: 500 }),
      debt({ name: "Financiamento", interest_rate_pct: 30, interest_rate_period: "ano" }),
      debt({ name: "Rotativo", kind: "cartao_rotativo", outstanding_balance: 3000 }),
    ]);
    expect(order.items.map((i) => i.name)).toEqual(["Rotativo", "Financiamento", "Consignado"]);
    expect(order.items[1].monthly_rate_pct).toBeCloseTo(2.21, 2);
    expect(order.missing_rate).toEqual(["Rotativo"]);
  });

  it("taxa sem período não é usada (mesma regra do Mapa) e o desempate é o menor saldo", () => {
    const order = computeDebtPayoffOrder([
      debt({ name: "Grande", interest_rate_pct: 3.2, outstanding_balance: 9800 }),
      debt({ name: "Pequena", interest_rate_pct: 1.9, outstanding_balance: 6400 }),
    ]);
    expect(order.items.map((i) => i.name)).toEqual(["Pequena", "Grande"]);
    expect(order.first_basis).toBe("menor_saldo");
    expect(order.missing_rate).toEqual(["Pequena", "Grande"]);
  });

  it("dívida quitada ou zerada fica de fora", () => {
    const order = computeDebtPayoffOrder([
      debt({ name: "Paga", situation: "quitada" }),
      debt({ name: "Zerada", outstanding_balance: 0 }),
      debt({ name: "Ativa" }),
    ]);
    expect(order.items.map((i) => i.name)).toEqual(["Ativa"]);
  });
});

describe("resposta e rota", () => {
  it("o texto diz por onde começar, por quê, e pede a taxa quando falta", () => {
    const payoff = computeDebtPayoffOrder([
      debt({ name: "Financiamento moto", situation: "em_atraso", outstanding_balance: 9800, overdue_amount: 620, days_overdue: 4 }),
      debt({ name: "Empréstimo pessoal", situation: "em_atraso", outstanding_balance: 6400, overdue_amount: 450, days_overdue: 2 }),
    ]);
    const text = plain(semanticBlockText("get_debt_status", { facts: {}, breakdown: [], payoff_order: payoff })!);
    expect(text).toContain("Comece por *Financiamento moto*");
    expect(text).toContain("há 4 dia(s) (R$ 620,00)");
    expect(text).toContain("1. Financiamento moto: R$ 9.800,00");
    expect(text).toContain("2. Empréstimo pessoal: R$ 6.400,00");
    expect(text).toContain("Não tenho a taxa de juros de nenhuma delas");
    expect(text).not.toMatch(/Proteger o que já está funcionando/);
  });

  it("debt_priority vai para a situação das dívidas com a ordem de quitação", () => {
    const q = { id: "q1", metric: "debt_priority", operation: "value", filters: [], group_by: [], limit: null, depends_on: [] } as any;
    expect(mappingForQuery(q, {} as any)).toMatchObject({ tool: "get_debt_status", args: { order: "payoff" } });
  });

  it("a frase vai direto para a ordem, nunca para pagamento", () => {
    for (const text of ["Qual dívida eu devo pagar primeiro?", "por qual dívida eu começo?", "qual dívida devo quitar antes?"]) {
      const turn: any = deterministicConversationFastPath({ text, memory: null });
      expect(turn?.mode, text).toBe("read");
      expect(turn?.financial_read?.queries?.[0]?.metric, text).toBe("debt_priority");
    }
  });

  it("as duas instruções do interpretador mandam a pergunta para debt_priority", () => {
    const src = readFileSync("supabase/functions/_shared/agent/v3/SemanticInterpreterV3.ts", "utf8");
    const full = src.slice(src.indexOf("35p1. "), src.indexOf("35p1. ") + 600);
    expect(full).toContain("qual dívida eu pago primeiro?");
    expect(full).toContain("metric=debt_priority");
    const lean = src.slice(src.indexOf("const SYSTEM_LEAN"));
    expect(lean).toMatch(/qual dívida eu pago primeiro\?[^\n]*metric=debt_priority/);
  });

  it("ponta a ponta: executa sem pedir nada e passa pelos gates", async () => {
    const NOW = new Date("2026-12-24T06:00:30Z");
    const text = "Qual dívida eu devo pagar primeiro?";
    const spec = {
      version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
      canonical_request: text, inherit_topic: false, references: [],
      tasks: [{ kind: "financial_query", family: "financial.query", metric: "debt_priority", operation: "value", group_by: [], filters: [], periods: [], limit: null, comparison: null }],
    };
    const month = { from: "2026-12-01", to: "2026-12-31", label: "este mês" };
    const bridged: any = bridgeTurnSpecV3ToRuntime(spec as never, NOW);
    expect(bridged.ok).toBe(true);
    const compiled: any = compileFinancialReadFromTurn({ turn: bridged.contract, period: month, comparison_period: null } as any);
    const payoff = computeDebtPayoffOrder([
      debt({ name: "Financiamento moto", situation: "em_atraso", outstanding_balance: 9800, overdue_amount: 620, days_overdue: 4 }),
      debt({ name: "Empréstimo pessoal", situation: "em_atraso", outstanding_balance: 6400, overdue_amount: 450, days_overdue: 2 }),
    ]);
    const out: any = await runSemanticTurn({
      text, acts: ["read_financial"] as never, constraints: { period: false, dimension: false, entity: false },
      period: month, comparison_period: null, topic_state: null, max_queries: 1, investigation_enabled: false, now: NOW,
      preservation_enforced: true, typical_monthly_enabled: true, authoritative_contract: true, failure_reply: "falha",
    } as never, {
      compile: async () => compiled, loadOptions: async () => [], recordStage: () => {},
      runEngine: async (tool: string, args: any) => {
        expect(tool).toBe("get_debt_status");
        expect(args).toMatchObject({ order: "payoff" });
        return {
          ok: true, duration_ms: 1,
          result: {
            engine: "debt_status", facts: { debts_analyzed: 2, overdue_count: 2, overdue_amount: 1070, total_outstanding: 16200 },
            breakdown: [
              { name: "Financiamento moto", outstanding_balance: 9800, overdue_amount: 620, situation: "em_atraso" },
              { name: "Empréstimo pessoal", outstanding_balance: 6400, overdue_amount: 450, situation: "em_atraso" },
            ],
            payoff_order: payoff,
          },
        };
      },
    } as never);
    expect(out.telemetry.executed_by).not.toBe("honest_domain_failure");
    expect(plain(out.deterministic_text)).toContain("Comece por *Financiamento moto*");
  });
});
