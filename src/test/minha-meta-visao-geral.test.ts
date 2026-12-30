// Rodada de 28/12/2026 (D05): "como está minha meta?" voltava "Quando você diz “minha meta”, qual meta
// você quer dizer?". Sem nome e sem meta em foco, "minha meta" são as metas da pessoa: a visão geral.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { groundTurnContract } from "../../supabase/functions/_shared/agent/core/GroundingEngine";
import { normalizeConversationTurnContract } from "../../supabase/functions/_shared/agent/core/ConversationTurnContract";

function goalRead(expression: string, opts: { goal?: string | null; filters?: Array<{ field: string; op: string; value: string }> } = {}) {
  return normalizeConversationTurnContract({
    version: "conversation_turn_contract.v2", act: "new_request", mode: "read", domain: "financial_read",
    canonical_request: "Como está minha meta?", inherit_focus: false,
    focus: { category: null, merchant: null, goal: opts.goal ?? null, period_expression: null, period_expressions: [] },
    action: null, direct_reply: null, clarification_question: null,
    resolution: { intent: "resolved", reference: "resolved", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
    reference: { kind: "previous_entity", target: "goal", expression, status: "resolved" },
    financial_read: { intent: "lookup", queries: [{ metric: "goal_progress", operation: "value", group_by: [], filters: opts.filters ?? [], limit: null }] },
    advisory_kind: null,
  })!;
}

const empty = { references: [], active_topic_id: null, active_category: null, active_merchant: null } as never;

describe("\"como está minha meta?\" sem meta em foco", () => {
  for (const expression of ["minha meta", "a meta", "minhas metas", "Minha Meta"]) {
    it(`"${expression}" vira a visão das metas, sem perguntar qual`, () => {
      const g = groundTurnContract(goalRead(expression), empty);
      expect(g.ok).toBe(true);
      expect(g.clarification).toBeNull();
      expect(g.turn.reference).toBeNull();
      expect(g.reference.reason).toBe("owned_goals_overview");
      expect(g.turn.financial_read?.queries[0].metric).toBe("goal_progress");
    });
  }

  it("pronome (\"essa meta\") sem meta na conversa continua perguntando", () => {
    const g = groundTurnContract(goalRead("essa meta"), empty);
    expect(g.ok).toBe(false);
    expect(g.clarification).toMatch(/qual meta/);
  });

  it("meta com nome (\"meta da viagem\") não vira visão geral", () => {
    const g = groundTurnContract(goalRead("meta da viagem"), empty);
    expect(g.reference.reason).not.toBe("owned_goals_overview");
  });

  it("meta de gasto de uma categoria mantém o filtro (não vira visão geral)", () => {
    const g = groundTurnContract(goalRead("minha meta", { filters: [{ field: "category", op: "eq", value: "Lazer" }] }), empty);
    expect(g.reference.reason).not.toBe("owned_goals_overview");
    expect(g.turn.financial_read?.queries[0].filters).toEqual([{ field: "category", op: "eq", value: "Lazer" }]);
  });

  // Rodada de 30/12 (gastador_lazer): o pedido já dizia "Como está a meta de Lazer?" (foco Lazer, lido do
  // histórico), com a referência "minha meta"; a checagem ainda perguntava qual meta.
  it("pedido que já nomeia a meta lê essa meta, sem perguntar", () => {
    const g = groundTurnContract(goalRead("minha meta", { goal: "Lazer", filters: [{ field: "category", op: "eq", value: "Lazer" }] }), empty);
    expect(g.ok).toBe(true);
    expect(g.clarification).toBeNull();
    expect(g.reference.reason).toBe("owned_goal_named_in_turn");
    expect(g.turn.reference).toBeNull();
    expect(g.turn.focus.goal).toBe("Lazer");
    expect(g.turn.financial_read?.queries[0].filters).toEqual([{ field: "category", op: "eq", value: "Lazer" }]);
  });

  it("a execução usa o contrato que a checagem devolveu", () => {
    const src = readFileSync("supabase/functions/_shared/agent/core/AgentCoreV2.ts", "utf8");
    expect(src).toContain("if (groundedTurn.ok) contract = groundedTurn.turn;");
  });

  it("o interpretador tem a regra para \"como está minha meta?\" sem nome", () => {
    const src = readFileSync("supabase/functions/_shared/agent/v3/SemanticInterpreterV3.ts", "utf8");
    expect(src).toMatch(/"Como está minha meta\?" \/ "e a meta\?" SEM nome/);
    expect(src).toMatch(/"Como está minha meta\?" sem nome e sem meta em foco = goal_query overview/);
  });
});

import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import { isOwnedGoalsExpression } from "../../supabase/functions/_shared/agent/core/OwnedGoalsExpression";

// Rodada de 30/12 depois do PR 620: o intérprete mandou "minha meta" como NOME da meta (goal.value) e como
// referência; a ponte virava isso em filtro e meta em foco, e a checagem ainda perguntava qual.
describe("\"minha meta\" como nome da meta", () => {
  const spec = (value: string) => ({
    version: "nino_turn_spec.v3", kind: "task", act: "new_request", response_intent: "execute",
    canonical_request: "Como está minha meta?", inherit_topic: false,
    references: [{ kind: "entity_reference", target: "goal", expression: "minha meta", source: "current_turn" }],
    tasks: [{ kind: "goal_query", family: "goals", operation: "progress", goal: { value, source: "current_turn", source_span: value } }],
  }) as never;

  it("a ponte não vira \"minha meta\" em filtro nem em meta em foco", () => {
    const b = bridgeTurnSpecV3ToRuntime(spec("minha meta"));
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b.contract.focus.goal).toBeNull();
    expect(b.contract.financial_read?.queries[0].filters).toEqual([]);
    const g = groundTurnContract(b.contract, empty);
    expect(g.ok).toBe(true);
    expect(g.reference.reason).toBe("owned_goals_overview");
  });

  it("nome de verdade (\"Dízimo\") continua filtrando", () => {
    const b = bridgeTurnSpecV3ToRuntime(spec("Dízimo"));
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b.contract.financial_read?.queries[0].filters).toEqual([{ field: "category", op: "eq", value: "Dízimo" }]);
  });

  it("filtro \"minha meta\" que já chegou ao contrato também é tirado na checagem", () => {
    const g = groundTurnContract(goalRead("minha meta", { goal: "minha meta", filters: [{ field: "category", op: "eq", value: "minha meta" }] }), empty);
    expect(g.ok).toBe(true);
    expect(g.turn.financial_read?.queries[0].filters).toEqual([]);
    expect(g.turn.focus.goal).toBeNull();
  });

  it("reconhece só as formas sem nome", () => {
    for (const s of ["minha meta", "Minha meta?", "a meta", "minhas metas", "meta"]) expect(isOwnedGoalsExpression(s)).toBe(true);
    for (const s of ["meta da viagem", "essa meta", "Dízimo", "", "meta de lazer"]) expect(isOwnedGoalsExpression(s)).toBe(false);
  });
});
