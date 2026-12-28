/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase falso e contratos parciais */
// Incidente de 28/12/2026 (WhatsApp do Daniel): o lembrete "Parcela de Celular venceu ontem... responda sim que eu
// registro" deixou um rascunho SEM conta; o "sim" falhou no banco ("account_id required"). Logo depois,
// "Paguei a parcela do celular hoje" perguntou "qual dívida você quer dizer?" e "Dívida parcela de celular" virou
// pedido de gasto novo. Três causas, três correções, e três cenários novos na bateria (L01, L02, L03).
import { describe, expect, it } from "vitest";
import { chooseDebtPaymentAccount } from "../../supabase/functions/_shared/agent/core/DebtPaymentAccount";
import { proposeActionFor } from "../lib/engine/proposedAction";
import { executeConfirmation } from "../../supabase/functions/_shared/agent/core/PendingConfirmations";
import { confirmAndBuildReceipt } from "../../supabase/functions/_shared/agent/core/ConfirmAndReceipt";
import { groundTurnContract, namedEntityFromExpression } from "../../supabase/functions/_shared/agent/core/GroundingEngine";
import { referenceFromOpenDraft, withOpenDraftReference } from "../../supabase/functions/_shared/agent/core/ConversationReferenceStore";
import { normalizeConversationTurnContract } from "../../supabase/functions/_shared/agent/core/ConversationTurnContract";
import { lifecycleToolByName } from "../../supabase/functions/_shared/agent/core/LifecycleTools";
import { executeConversation, refDate } from "../../supabase/functions/_shared/synthetic/plan.mjs";
import { SCENARIOS } from "../../supabase/functions/_shared/synthetic/scenarios.mjs";

const ITAU = { id: "6c1cf814-0000-4000-8000-000000000001", name: "Banco Itaú" };
const NUBANK = { id: "6c1cf814-0000-4000-8000-000000000002", name: "Nubank" };

describe("de qual conta sai o pagamento da dívida", () => {
  it("a conta das parcelas anteriores da mesma dívida vem primeiro", () => {
    expect(chooseDebtPaymentAccount({ accounts: [ITAU, NUBANK], last_payment_account_id: NUBANK.id }))
      .toEqual({ kind: "one", account: NUBANK, source: "last_payment" });
  });
  it("com uma conta só, é ela", () => {
    expect(chooseDebtPaymentAccount({ accounts: [ITAU] })).toEqual({ kind: "one", account: ITAU, source: "only_account" });
  });
  it("várias contas sem histórico: pergunta, nunca chuta", () => {
    expect(chooseDebtPaymentAccount({ accounts: [ITAU, NUBANK] })).toEqual({ kind: "many", accounts: [ITAU, NUBANK] });
  });
  it("a conta dita pela pessoa vence o histórico", () => {
    expect(chooseDebtPaymentAccount({ accounts: [ITAU, NUBANK], hint: "nubank", last_payment_account_id: ITAU.id }))
      .toMatchObject({ kind: "one", account: NUBANK, source: "named" });
  });
  it("sem conta ativa: nenhuma", () => {
    expect(chooseDebtPaymentAccount({ accounts: [] })).toEqual({ kind: "none" });
  });
});

const reminder = {
  kind: "debt_overdue",
  evidence: { signals: [{ evidence: {
    debt_id: "e6a46a6e-8a8b-4bd3-a2bf-86fa0ccf0705", debt_name: "Celular", installment_amount: 500,
    outstanding_balance: 7000, due_state: "overdue", days_until: -1, cycle_status: "unknown", cycle_paid_at: null,
  } }] },
};

describe("o lembrete só oferece o 'sim' com a conta certa", () => {
  it("com a conta resolvida, o rascunho já nasce com ela e o texto diz de onde sai", () => {
    const action = proposeActionFor(reminder, "2026-12-28", { payment_account: ITAU })!;
    expect(action.payload).toMatchObject({ account_id: ITAU.id, amount: 500, installments_covered: 1 });
    expect(action.confirm_text).toContain("saindo de Banco Itaú");
  });
  it("conta impossível de escolher: sem 'responda sim' (a pessoa ainda pode contar que pagou)", () => {
    expect(proposeActionFor(reminder, "2026-12-28", { payment_account: null })).toBeNull();
  });
});

/** Supabase falso: pending_confirmations, accounts e debt_payments em memória; rpc registra a chamada. */
function fakeSb(opts: { accounts: any[]; lastPaymentAccount?: string | null; payload: any }) {
  const state: any = { payload: { ...opts.payload }, rpc: [] as any[] };
  const chain = (table: string) => {
    const q: any = {
      _update: null,
      select: () => q, eq: () => q, not: () => q, order: () => q, limit: () => q, gt: () => q,
      update: (patch: any) => { q._update = patch; return q; },
      maybeSingle: async () => (table === "pending_confirmations" ? { data: { payload: state.payload, status: "pending" } } : { data: null }),
      then: (resolve: any) => {
        if (q._update && table === "pending_confirmations") { state.payload = q._update.payload; return resolve({ error: null }); }
        if (table === "accounts") return resolve({ data: opts.accounts, error: null });
        if (table === "debt_payments") return resolve({ data: opts.lastPaymentAccount ? [{ account_id: opts.lastPaymentAccount }] : [] });
        return resolve({ data: [], error: null });
      },
    };
    return q;
  };
  const sb: any = {
    from: chain,
    rpc: async (name: string, args: any) => {
      state.rpc.push({ name, args, payload: { ...state.payload } });
      return state.payload.account_id
        ? { data: { ok: true, result: { payment_id: "p1", amount: 500 } }, error: null }
        : { data: null, error: { message: "account_id required" } };
    },
  };
  return { sb, state };
}

describe("o 'sim' nunca chega ao banco sem conta", () => {
  const pending = { id: "a86c0164-74fa-4a62-a517-66f5e3734479", kind: "debt_payment", user_id: "u" };
  it("rascunho antigo sem conta: a conta é escolhida antes de gravar", async () => {
    const { sb, state } = fakeSb({ accounts: [ITAU], payload: { debt_id: "d1", amount: 500, account_id: null } });
    const out = await executeConfirmation(sb, pending as any);
    expect(state.rpc).toHaveLength(1);
    expect(state.rpc[0].payload.account_id).toBe(ITAU.id);
    expect(out.error).toBeNull();
  });
  it("várias contas sem histórico: nada é gravado e o Nino pergunta de qual conta saiu", async () => {
    const { sb, state } = fakeSb({ accounts: [ITAU, NUBANK], payload: { debt_id: "d1", amount: 500, account_id: null } });
    const out = await confirmAndBuildReceipt(sb, pending as any);
    expect(state.rpc).toHaveLength(0);
    expect(out.ok).toBe(false);
    expect(out.reply_kind).toBe("question");
    expect(out.reply).toContain("de qual conta saiu");
    expect(out.reply).toContain("Banco Itaú");
    expect(out.reply).not.toMatch(/Não consegui concluir/);
  });
});

const write = (expression: string) => normalizeConversationTurnContract({
  version: "conversation_turn_contract.v2", act: "new_request", mode: "write", domain: "financial_write",
  canonical_request: "Registrar pagamento da parcela", inherit_focus: true,
  focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
  action: { version: "action_ir.v1", action: "debt.pay", slots: {} },
  direct_reply: null, clarification_question: null,
  resolution: { intent: "resolved", reference: "resolved", time: "not_applicable", entity: "not_applicable", action: "resolved" },
  reference: { kind: "previous_entity", target: "debt", expression, status: "resolved" },
  financial_read: null, advisory_kind: null,
})!;

describe("a dívida citada pelo lembrete ou pelo nome não vira 'qual dívida?'", () => {
  it("um nome não é pronome: 'celular' e 'parcela do celular' buscam a dívida pelo nome", () => {
    expect(namedEntityFromExpression("celular")).toBe("celular");
    expect(namedEntityFromExpression("a parcela do celular")).toBe("celular");
    expect(namedEntityFromExpression("essa parcela")).toBeNull();
    expect(namedEntityFromExpression("dela")).toBeNull();
  });

  it("'Paguei a parcela do celular hoje' sem nada guardado na conversa: segue com a dívida 'celular'", () => {
    const grounded = groundTurnContract(write("celular"), { references: [] } as any, new Date("2026-12-28T11:20:41Z"));
    expect(grounded.ok).toBe(true);
    expect(grounded.turn.action?.slots.debt).toBe("celular");
  });

  it("'já paguei essa parcela' com o rascunho do lembrete aberto: a dívida é a do lembrete", () => {
    const draft = referenceFromOpenDraft({
      draft_id: "a86c0164", target: "debt", label: "Celular",
      created_at: "2026-12-28T11:17:12Z", expires_at: "2026-12-28T23:17:12Z",
    });
    const memory = { references: withOpenDraftReference([], draft) } as any;
    const grounded = groundTurnContract(write("essa parcela"), memory, new Date("2026-12-28T11:20:41Z"));
    expect(grounded.ok).toBe(true);
    expect(grounded.turn.action?.slots.debt).toBe("Celular");
  });

  it("sem rascunho e com pronome solto, continua perguntando qual dívida", () => {
    const grounded = groundTurnContract(write("essa parcela"), { references: [] } as any, new Date("2026-12-28T11:20:41Z"));
    expect(grounded.ok).toBe(false);
    expect(grounded.clarification).toMatch(/qual dívida/);
  });
});

describe("bateria: cenários L do lembrete de parcela", () => {
  const ref = refDate("2026-12-28");
  const L = (id: string) => SCENARIOS.find((s: any) => s.id === id);
  async function run(id: string, script: (text: string, n: number) => string, txs: any[]) {
    const sent: string[] = [];
    const io: any = {
      newConversation: async () => ({ conversation_id: "c1", since: "2026-12-28T00:00:00Z" }),
      event: async () => ({ body: "Parcela de Empréstimo pessoal venceu ontem\n\nSe já pagou, responda *sim* que eu registro o pagamento de R$ 450,00 em “Empréstimo pessoal”, saindo de Conta. Se ainda não, é só seguir." }),
      turn: async (_p: string, _c: unknown, text: string) => { sent.push(text); return { reply: script(text, sent.length), run: { tokens_in: 0, tokens_out: 0 } }; },
      txs: async () => txs,
      cleanup: async () => undefined,
    };
    const res: any = await executeConversation({ desc: { scenario_id: id, persona_id: "endividada", style: "neutro", rep: 0 }, ref, io } as any);
    return { res, sent };
  }
  const paid = [{ amount: 450, type: "expense", occurred_at: "2026-12-28", description: "Pagamento de dívida: Empréstimo pessoal", status: "confirmed", category: null }];

  it("existem para a persona com dívidas e começam pelo lembrete", () => {
    for (const id of ["L01", "L02", "L03"]) expect(L(id)?.area).toBe("registro_divida");
  });

  it("L01: o 'sim' ao lembrete registra a parcela uma vez", async () => {
    const { res, sent } = await run("L01", () => "Pagamento de dívida registrado: 450. ✅", paid);
    expect(sent).toEqual(["sim"]);
    expect(res.verdict).toBe("CORRECT");
  });

  it("L01 reprova a falha de 28/12 (nada gravado)", async () => {
    const { res } = await run("L01", () => "Não consegui concluir a operação — ela NÃO foi registrada. Quer tentar de novo?", []);
    expect(res.verdict).toBe("MISS");
  });

  it("L02: contar que pagou pelo nome e confirmar registra uma vez", async () => {
    const script = (_t: string, n: number) => ["Registrar pagamento em “Empréstimo pessoal” em R$ 450,00, saindo de Conta. Confirma?", "Pagamento de dívida registrado: 450. ✅"][n - 1];
    const { res, sent } = await run("L02", script, paid);
    expect(sent).toEqual(["paguei a parcela do empréstimo pessoal hoje", "sim"]);
    expect(res.verdict).toBe("CORRECT");
  });

  it("L03 reprova o 'qual dívida?' de 28/12", async () => {
    const { res, sent } = await run("L03", () => "Quando você diz “essa parcela”, qual dívida você quer dizer?", []);
    expect(sent).toEqual(["já paguei essa parcela", "sim"].slice(0, sent.length));
    expect(res.verdict).toBe("MISS");
  });

  it("sem suporte a acontecimento na bateria, o cenário vira INFRA (não conta como erro do Nino)", async () => {
    const io: any = { newConversation: async () => ({ conversation_id: "c1", since: "x" }), turn: async () => ({}), txs: async () => [], cleanup: async () => undefined };
    const res: any = await executeConversation({ desc: { scenario_id: "L01", persona_id: "endividada", style: "neutro", rep: 0 }, ref, io } as any);
    expect(res.verdict).toBe("INFRA");
  });
});

describe("pagar dívida pelo chat já escolhe a conta", () => {
  function ctxWith(accounts: any[], text: string) {
    const drafts: any[] = [];
    const debt = { id: "d1", name: "Celular", creditor: "Robson", outstanding_balance: 7000, installment_amount: 500, installments_total: 21, installments_paid: 7, status: "active" };
    const q = (table: string): any => {
      const o: any = { select: () => o, eq: () => o, not: () => o, order: () => o, limit: () => o,
        then: (r: any) => r(table === "debts" ? { data: [debt], error: null } : table === "accounts" ? { data: accounts, error: null } : { data: [], error: null }) };
      return o;
    };
    const sb: any = { from: q, rpc: async (_n: string, args: any) => { drafts.push(args); return { data: "draft-1", error: null }; } };
    return { ctx: { sb, user_id: "u", conversation_id: "c1", user_text: text } as any, drafts };
  }
  const tool = lifecycleToolByName("lifecycle_debt_payment_draft")!;

  it("'paguei a parcela do celular': uma parcela, saindo da única conta", async () => {
    const { ctx, drafts } = ctxWith([ITAU], "Paguei a parcela do celular hoje");
    const out: any = await tool.execute(ctx, { debt: "celular" });
    expect(out.ok).toBe(true);
    expect(drafts[0].p_payload).toMatchObject({ amount: 500, account_id: ITAU.id, installments_covered: 1 });
    expect(drafts[0].p_summary).toContain("saindo de Banco Itaú");
  });

  it("duas contas e nenhum pagamento anterior: pergunta a conta antes de criar o rascunho", async () => {
    const { ctx, drafts } = ctxWith([ITAU, NUBANK], "Paguei a parcela do celular hoje");
    const out: any = await tool.execute(ctx, { debt: "celular" });
    expect(out).toMatchObject({ ok: false, error: "account_ambiguous" });
    expect(out.result.accounts.map((a: any) => a.name)).toEqual(["Banco Itaú", "Nubank"]);
    expect(drafts).toHaveLength(0);
  });
});
