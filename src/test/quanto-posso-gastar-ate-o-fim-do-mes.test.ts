/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures de pipeline parciais */
// "Quanto posso gastar até o fim do mês?" responde o que sobra (escolha do Daniel, 21/12): o mesmo número da tela
// inicial ("Livre após compromissos conhecidos"), com a conta. Antes, saía a previsão de gasto ou o saldo de hoje.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../supabase/functions/_shared/engine/metrics", () => ({
  computeAgentSnapshot: async () => ({
    today: "2026-12-21", month_end: "2026-12-31", formula_version: "financial_snapshot_contract.v9",
    available_today: 3000, confirmed_future_income: 500, estimated_fixed_income: 0,
    known_future_commitments: 1200, card_due_this_month: 800, card_due_estimated: false,
    free_after_known_commitments: 1500, source_transaction_count: 40,
    commitment_agenda: {
      pending_items: [
        { name: "Aluguel", type: "expense", amount: 1000, date: "2026-12-28", source: "recurring", estimated: false },
        { name: "Internet", type: "expense", amount: 200, date: "2026-12-26", source: "recurring", estimated: false },
        { name: "Fatura Itaú", type: "expense", amount: 800, date: "2026-12-25", source: "card_statement", estimated: false },
        { name: "IPVA", type: "expense", amount: 900, date: "2027-01-10", source: "recurring", estimated: false },
      ],
      items: [],
    },
  }),
}));

import { get_spendable_until_month_end } from "../../supabase/functions/_shared/agent/tools";
import { semanticBlockText } from "../../supabase/functions/_shared/agent/core/SemanticAnswerFormatter";
import { mappingForQuery } from "../../supabase/functions/_shared/agent/core/IRCapabilityAdapter";
import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import { compileFinancialReadFromTurn } from "../../supabase/functions/_shared/agent/core/TurnContractFinancialAdapter";
import { runSemanticTurn } from "../../supabase/functions/_shared/agent/core/SemanticTurnPipeline";

const NOW = new Date("2026-12-21T12:00:00Z");
// Intl usa espaço não separável depois de "R$".
const plain = (t: string) => t.replace(/\u00a0/g, " ");

describe("quanto posso gastar até o fim do mês", () => {
  it("a ferramenta devolve o número da tela inicial e a conta que leva a ele", async () => {
    const out: any = await get_spendable_until_month_end({ sb: {} as any, user_id: "u" } as any);
    expect(out.ok).toBe(true);
    expect(out.result.spendable).toBe(1500);
    expect(out.result.components_match).toBe(true);
    expect(out.result.days_left).toBe(11);
    expect(out.result.per_day).toBeCloseTo(1500 / 11, 2);
    // Só contas que vencem até o fim do mês, maiores primeiro; o IPVA de janeiro fica de fora.
    expect(out.result.largest_commitments.map((c: any) => c.name)).toEqual(["Aluguel", "Fatura Itaú", "Internet"]);
  });

  it("o texto dá o valor que sobra e mostra a conta", async () => {
    const out: any = await get_spendable_until_month_end({ sb: {} as any, user_id: "u" } as any);
    const text = plain(semanticBlockText("get_spendable_until_month_end", out.result)!);
    expect(text).toContain("sobram *R$ 1.500,00*");
    expect(text).toContain("Saldo hoje: R$ 3.000,00");
    expect(text).toContain("Entradas confirmadas: R$ 500,00");
    expect(text).toContain("Contas que ainda vencem: R$ 1.200,00");
    expect(text).toContain("Fatura deste mês: R$ 800,00");
    expect(text).not.toContain("IPVA");
  });

  it("quando as contas passam do que a pessoa tem, diz quanto falta", () => {
    const text = plain(semanticBlockText("get_spendable_until_month_end", {
      engine: "get_spendable_until_month_end", spendable: -250, month_end: "2026-12-31", components_match: false,
      composition: {}, days_left: 11, per_day: 0, largest_commitments: [],
    })!);
    expect(text).toContain("faltam *R$ 250,00*");
    expect(text).not.toContain("por dia");
  });

  it("spendable_amount vai para a ferramenta nova, não para a previsão de gasto", () => {
    const q = (operation: string) => ({ id: "q1", metric: "spendable_amount", operation, group_by: [], filters: [], limit: null, depends_on: [] } as any);
    expect(mappingForQuery(q("value"), {} as any)?.tool).toBe("get_spendable_until_month_end");
    expect(mappingForQuery(q("forecast"), {} as any)?.tool).toBe("get_spendable_until_month_end");
  });

  it("as duas instruções do interpretador mandam a pergunta para spendable_amount", () => {
    const src = readFileSync("supabase/functions/_shared/agent/v3/SemanticInterpreterV3.ts", "utf8");
    const full = src.slice(src.indexOf("35l. "), src.indexOf("35l1. "));
    expect(full).toContain("quanto posso gastar até o fim do mês?");
    expect(full).toContain("metric=spendable_amount");
    const lean = src.slice(src.indexOf("const SYSTEM_LEAN"));
    expect(lean).toMatch(/quanto posso\/consigo gastar até o fim do mês\?[^\n]*metric=spendable_amount/);
  });

  it("ponta a ponta: executa sem pedir período e passa pelos gates", async () => {
    const text = "quanto eu consigo gastar até o fim do mês?";
    const spec = {
      version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
      canonical_request: text, inherit_topic: false, references: [],
      tasks: [{ kind: "financial_query", family: "financial.query", metric: "spendable_amount", operation: "value", group_by: [], filters: [], periods: [], limit: null, comparison: null }],
    };
    const month = { from: "2026-12-01", to: "2026-12-31", label: "este mês" };
    const bridged: any = bridgeTurnSpecV3ToRuntime(spec as never, NOW);
    expect(bridged.ok).toBe(true);
    const compiled: any = compileFinancialReadFromTurn({ turn: bridged.contract, period: month, comparison_period: null } as any);
    const out: any = await runSemanticTurn({
      text, acts: ["read_financial"] as never, constraints: { period: false, dimension: false, entity: false },
      period: month, comparison_period: null, topic_state: null, max_queries: 1, investigation_enabled: false, now: NOW,
      preservation_enforced: true, typical_monthly_enabled: true, authoritative_contract: true, failure_reply: "falha",
    } as never, {
      compile: async () => compiled, loadOptions: async () => [], recordStage: () => {},
      runEngine: async (tool: string) => {
        expect(tool).toBe("get_spendable_until_month_end");
        const r: any = await get_spendable_until_month_end({ sb: {} as any, user_id: "u" } as any);
        return { ok: r.ok, result: r.result, error: r.error, duration_ms: 1 };
      },
    } as never);
    expect(out.telemetry.executed_by).not.toBe("honest_domain_failure");
    expect(plain(out.deterministic_text)).toContain("R$ 1.500,00");
  });
});
