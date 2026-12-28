import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { proposeActionFor } from "@/lib/engine/proposedAction";
import { buildConfirmedActionRecord } from "@/lib/engine/actionLedger";
import { AUTONOMY_CATALOG } from "@/lib/engine/autonomyCatalog";

const debtEvidence = (over: Record<string, unknown> = {}) => ({
  signals: [{
    key: "debt_due:x", amount: 1316.16,
    evidence: {
      debt_id: "b89aa156-31bc-4c88-9bed-c220149ac503", debt_name: "Crediário automático", due_state: "overdue",
      days_until: -1, installment_amount: 1316.16, outstanding_balance: 47381.76, cycle_paid_at: null, cycle_status: "unknown",
      ...over,
    },
  }],
});

describe("ação proposta junto com o aviso", () => {
  it("parcela vencida: propõe registrar o pagamento com o valor da parcela", () => {
    const action = proposeActionFor({ kind: "debt_overdue", evidence: debtEvidence() }, "2026-11-30");
    expect(action).toMatchObject({
      action_kind: "debt.pay", confirmation_kind: "debt_payment", expires_hours: 12,
      payload: { debt_id: "b89aa156-31bc-4c88-9bed-c220149ac503", amount: 1316.16, paid_at: "2026-11-30", installments_covered: 1, account_id: null },
    });
    expect(action?.confirm_text).toMatch(/responda \*sim\*/);
    expect(action?.confirm_text).toMatch(/R\$\s?1\.316,16/);
  });
  it("vence amanhã: propõe; vence em 7 dias: não", () => {
    expect(proposeActionFor({ kind: "debt_due_soon", evidence: debtEvidence({ due_state: "due_soon", days_until: 1 }) }, "2026-11-26")).not.toBeNull();
    expect(proposeActionFor({ kind: "debt_due_soon", evidence: debtEvidence({ due_state: "due_soon", days_until: 7 }) }, "2026-11-22")).toBeNull();
  });
  it("ciclo já pago, valor desconhecido ou maior que o saldo: sem ação", () => {
    expect(proposeActionFor({ kind: "debt_overdue", evidence: debtEvidence({ cycle_paid_at: "2026-11-29" }) }, "2026-11-30")).toBeNull();
    expect(proposeActionFor({ kind: "debt_overdue", evidence: debtEvidence({ installment_amount: 0 }) }, "2026-11-30")).toBeNull();
    expect(proposeActionFor({ kind: "debt_overdue", evidence: debtEvidence({ installment_amount: 900, outstanding_balance: 100 }) }, "2026-11-30")).toBeNull();
  });
  it("tipos sem ação mapeada ficam como estão", () => {
    expect(proposeActionFor({ kind: "emotional_checkin_event", evidence: {} }, "2026-11-30")).toBeNull();
    expect(proposeActionFor({ kind: "debt_overdue", evidence: {} }, "2026-11-30")).toBeNull();
  });
  it("registrar pagamento é mover dinheiro: sempre com confirmação", () => {
    expect(AUTONOMY_CATALOG["debt.pay"]).toMatchObject({ max_level: "A1", money_movement: true });
  });
  it("o registro liga a ação ao aviso e marca a origem como proativa", () => {
    const row = buildConfirmedActionRecord({
      user_id: "u", confirmation_id: "c", confirmation_kind: "debt_payment",
      payload: { debt_id: "d", amount: 10, evidence_ref: { suggestion_id: "s1", channel: "whatsapp" } },
      result: { debt_id: "dddddddd" }, now: new Date("2026-11-30T12:00:00Z"),
    });
    expect(row).toMatchObject({ origin: "proactive", evidence_ref: { suggestion_id: "s1", channel: "whatsapp" }, action_kind: "debt.pay", undo_until: null });
    const chat = buildConfirmedActionRecord({ user_id: "u", confirmation_id: "c2", confirmation_kind: "transaction", payload: {}, result: {}, now: new Date() });
    expect(chat).toMatchObject({ origin: "user_request", evidence_ref: null });
  });
});

describe("ligações do A2 (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  const dispatcher = read("supabase/functions/_shared/agent/core/CommunicationDispatcherV3.ts");
  const fastPath = read("supabase/functions/_shared/agent/core/ConfirmationFastPath.ts");
  it("atrás da bandeira e nunca por cima de outra pendência", () => {
    expect(dispatcher).toMatch(/isEnabled\("proactive_actions_v1", userId\)/);
    expect(dispatcher).toMatch(/from\("pending_confirmations"\)[\s\S]{0,120}eq\("status", "pending"\)/);
  });
  it("o rascunho nasce antes do envio e é cancelado se o envio falha", () => {
    const draftAt = dispatcher.indexOf("createProposedDraft(sb, userId, prepared");
    const sendAt = dispatcher.indexOf('from("outbound_messages").insert');
    expect(draftAt).toBeGreaterThan(0);
    expect(draftAt).toBeLessThan(sendAt);
    expect(dispatcher).toMatch(/if \(outboundError\) await cancelDraft\(\)/);
  });
  it("a sugestão expira quando a pessoa muda de assunto e um 'sim' tardio não a executa", () => {
    // Antes de expirar, a frase é lida como resposta ao aviso ("paguei essa parcela" confirma; ver ProposalFollowUp).
    expect(fastPath).toMatch(/if \(act === "unrelated"\) \{\s*[\s\S]{0,300}proposalFollowUpOf[\s\S]{0,900}expireProactiveProposals/);
    expect(fastPath).toMatch(/proactiveProposal\) \{/);
  });
  it("o lote de resultados encontra a ação pela sugestão", () => {
    expect(read("supabase/functions/_shared/proactive/deliveryOutcomes.ts")).toMatch(/evidence_ref->>suggestion_id/);
  });
});
