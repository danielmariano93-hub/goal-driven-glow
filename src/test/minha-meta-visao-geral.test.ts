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
  });

  it("o interpretador tem a regra para \"como está minha meta?\" sem nome", () => {
    const src = readFileSync("supabase/functions/_shared/agent/v3/SemanticInterpreterV3.ts", "utf8");
    expect(src).toMatch(/"Como está minha meta\?" \/ "e a meta\?" SEM nome/);
    expect(src).toMatch(/"Como está minha meta\?" sem nome e sem meta em foco = goal_query overview/);
  });
});
