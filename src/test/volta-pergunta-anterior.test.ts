// Rodada de 31/12/2026 (X-ba0b8b51, X-f1cfbdd2): "volta ao que eu perguntei antes" voltava "Quando você diz
// “o que eu perguntei antes”, não ficou claro...", embora o pedido já fosse a pergunta anterior refeita.
import { describe, expect, it } from "vitest";
import { groundTurnContract } from "../../supabase/functions/_shared/agent/core/GroundingEngine";
import { normalizeConversationTurnContract } from "../../supabase/functions/_shared/agent/core/ConversationTurnContract";

function read(expression: string, target = "generic", queries = [{ metric: "expense_amount", operation: "sum", group_by: [], filters: [{ field: "category", op: "eq", value: "Pets" }], limit: null }]) {
  return normalizeConversationTurnContract({
    version: "conversation_turn_contract.v2", act: "follow_up", mode: "read", domain: "financial_read",
    canonical_request: "Quanto gastei em Pets em novembro?", inherit_focus: true,
    focus: { category: "Pets", merchant: null, goal: null, period_expression: "novembro", period_expressions: ["novembro"] },
    action: null, direct_reply: null, clarification_question: null,
    resolution: { intent: "resolved", reference: "resolved", time: "resolved", entity: "resolved", action: "not_applicable" },
    reference: { kind: "previous_result_set", target, expression, status: "resolved" },
    financial_read: { intent: "lookup", queries },
    advisory_kind: null,
  } as never)!;
}
const empty = { references: [], active_topic_id: null, active_category: null, active_merchant: null } as never;

describe("\"volta ao que eu perguntei antes\"", () => {
  for (const e of ["o que eu perguntei antes", "o q eu perguntei antes", "a pergunta anterior", "aquilo que perguntei primeiro"]) {
    it(`"${e}" com a pergunta já refeita segue sem perguntar`, () => {
      const g = groundTurnContract(read(e), empty);
      expect(g.ok).toBe(true);
      expect(g.clarification).toBeNull();
      expect(g.turn.reference).toBeNull();
      expect(g.turn.focus.category).toBe("Pets");
      expect(g.reference.reason).toBe("previous_question_restated");
    });
  }

  it("pronome solto (\"isso\") sem nada guardado continua perguntando", () => {
    const g = groundTurnContract(read("isso"), empty);
    expect(g.ok).toBe(false);
  });

  it("referência a dívida ou categoria não entra por aqui", () => {
    const g = groundTurnContract(read("o que eu perguntei antes", "debt"), empty);
    expect(g.reference.reason).not.toBe("previous_question_restated");
  });

  // Rodada de 02/01/2027 (X-dab35042): "me dá esse número rapidinho" logo depois do "quanto ainda consigo gastar".
  const spendable = [{ metric: "spendable_amount", operation: "value", group_by: [], filters: [], limit: null }];
  for (const e of ["esse número", "esse valor", "o total"]) {
    it(`"${e}" com a mesma conta refeita e sem recorte segue sem perguntar`, () => {
      const g = groundTurnContract(read(e, "generic", spendable as never), empty);
      expect(g.ok).toBe(true);
      expect(g.turn.reference).toBeNull();
    });
  }

  it("\"esse número\" com recorte herdado (categoria) continua pedindo a referência", () => {
    const g = groundTurnContract(read("esse número"), empty);
    expect(g.ok).toBe(false);
  });
});
