// "Qual o total das minhas dívidas?" → R$ 16.200 (moto + empréstimo).
// "e quanto deu ela?" respondia R$ 9.800, só a moto: o pronome escolhia em silêncio
// a primeira dívida do conjunto. Agora o pronome solto depois de uma visão de várias
// dívidas aponta para o conjunto que a pessoa viu (leitura repete o total e cada
// dívida), e pagar "dela" pergunta qual.
import { describe, expect, it } from "vitest";
import {
  captureReferenceObjects, resolveStructuredReference,
} from "../../supabase/functions/_shared/agent/core/ConversationReferenceStore";
import { applyGroundedReferenceScope, groundTurnContract } from "../../supabase/functions/_shared/agent/core/GroundingEngine";
import { get_debt_status } from "../../supabase/functions/_shared/agent/engineTools";
import { normalizeConversationTurnContract } from "../../supabase/functions/_shared/agent/core/ConversationTurnContract";

const NOW = new Date("2026-12-24T06:03:12Z");
const allDebts = {
  facts: { worst: { name: "Financiamento moto" }, next_due: null, total_outstanding: 16200, debts_analyzed: 2 },
  breakdown: [
    { name: "Financiamento moto", outstanding_balance: 9800, installment_amount: 620, situation: "em_atraso" },
    { name: "Empréstimo pessoal", outstanding_balance: 6400, installment_amount: 450, situation: "em_atraso" },
  ],
};
const ela = { kind: "previous_entity", target: "debt", expression: "ela", status: "resolved" } as never;

describe("pronome depois do total das dívidas", () => {
  it("guarda o conjunto que a pessoa viu, não só a mais crítica", () => {
    const refs = captureReferenceObjects([{ tool_name: "get_debt_status", ok: true, args: {}, result: allDebts }], NOW);
    expect(refs[0]).toMatchObject({ target: "debt", entity_labels: ["Financiamento moto", "Empréstimo pessoal"] });
  });

  it("'ela' fica com o conjunto e a leitura não recorta uma dívida só", () => {
    const refs = captureReferenceObjects([{ tool_name: "get_debt_status", ok: true, args: {}, result: allDebts }], NOW);
    const grounded = resolveStructuredReference(ela, refs, new Date("2026-12-24T06:03:16Z"));
    expect(grounded.status).toBe("resolved");
    expect(grounded.entity_labels).toEqual(["Financiamento moto", "Empréstimo pessoal"]);
    const args = applyGroundedReferenceScope("get_debt_status", {}, grounded);
    expect(args).toEqual({ debt_names: ["Financiamento moto", "Empréstimo pessoal"] });
    expect(args).not.toHaveProperty("debt_name");
  });

  it("depois de uma dívida só, 'ela' continua sendo essa dívida", () => {
    const one = {
      facts: { worst: null, next_due: { name: "Empréstimo Lucas" } },
      breakdown: [{ name: "Empréstimo Lucas", outstanding_balance: 1200, situation: "vence_em_breve" }],
    };
    const refs = captureReferenceObjects([{ tool_name: "get_debt_status", ok: true, args: {}, result: one }], NOW);
    const grounded = resolveStructuredReference(ela, refs, new Date("2026-12-24T06:03:16Z"));
    expect(grounded.entity_labels).toEqual(["Empréstimo Lucas"]);
    expect(applyGroundedReferenceScope("get_debt_status", {}, grounded)).toEqual({ debt_name: "Empréstimo Lucas" });
  });

  it("dívida já recortada no turno anterior publica só ela", () => {
    const scoped = { ...allDebts, applied_reference_scope: { target: "debt", entity_labels: ["Financiamento moto"] } };
    const refs = captureReferenceObjects([{ tool_name: "get_debt_status", ok: true, args: {}, result: scoped }], NOW);
    expect(refs[0].entity_labels).toEqual(["Financiamento moto"]);
  });

  it("pagar 'dela' depois do total pergunta qual dívida, nunca escolhe sozinho", () => {
    const refs = captureReferenceObjects([{ tool_name: "get_debt_status", ok: true, args: {}, result: allDebts }], NOW);
    const turn = normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2", act: "follow_up", mode: "write", domain: "financial_write",
      canonical_request: "Pagar 300 reais dela", inherit_focus: true,
      focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
      action: { version: "action_ir.v1", action: "debt.pay", slots: { amount: "300" } },
      direct_reply: null, clarification_question: null,
      resolution: { intent: "resolved", reference: "resolved", time: "not_applicable", entity: "not_applicable", action: "resolved" },
      reference: { kind: "previous_entity", target: "debt", expression: "dela", status: "resolved" },
      financial_read: null, advisory_kind: null,
    });
    const memory = { references: refs, active_topic_id: null, active_category: null, active_merchant: null } as any;
    const grounded = groundTurnContract(turn!, memory, new Date("2026-12-24T06:03:16Z"));
    expect(grounded.ok).toBe(false);
    expect(grounded.clarification).toMatch(/qual dívida/);
    expect(grounded.turn.action?.slots.debt).toBeUndefined();
  });

  it("o motor devolve o total das duas e declara o conjunto; conjunto que mudou pede qual", async () => {
    const rows = [
      { id: "d1", name: "Financiamento moto", status: "active", outstanding_balance: 9800, original_amount: 12000, installment_amount: 620, due_day: 20 },
      { id: "d2", name: "Empréstimo pessoal", status: "active", outstanding_balance: 6400, original_amount: 8000, installment_amount: 450, due_day: 22 },
    ];
    const sb = { from: (table: string) => ({ select: () => ({ eq: async () => ({ data: table === "debts" ? rows : [] }) }) }) };
    const ctx = { sb, user_id: "u" } as any;
    const both: any = await get_debt_status(ctx, { debt_names: ["Financiamento moto", "Empréstimo pessoal"] });
    expect(both.ok).toBe(true);
    expect(both.result.facts.total_outstanding).toBe(16200);
    expect(both.result.applied_reference_scope).toEqual({ target: "debt", entity_labels: ["Financiamento moto", "Empréstimo pessoal"] });
    const stale: any = await get_debt_status(ctx, { debt_names: ["Financiamento moto", "Cartão antigo"] });
    expect(stale).toEqual({ ok: false, error: "debt_reference_ambiguous" });
  });
});
