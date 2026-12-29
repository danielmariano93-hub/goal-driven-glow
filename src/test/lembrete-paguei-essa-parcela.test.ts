/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase falso e linhas parciais */
// Bateria de 28/12 depois dos PRs 608–611: o "sim" ao lembrete da parcela passou a registrar, mas
// "paguei a parcela do empréstimo pessoal hoje" e "já paguei essa parcela" ainda viravam "me diz o valor e onde foi
// o gasto". Causa: o fast path de confirmação tratava qualquer frase que não fosse "sim"/"não" como outro assunto e
// EXPIRAVA o rascunho do aviso, justamente quando a pessoa fazia o que o aviso pediu ("se já pagou, me avisa").
import { describe, expect, it } from "vitest";
import { classifyProposalFollowUp, fixPaidVerbTypos, mentionsName } from "../../supabase/functions/_shared/agent/core/ProposalFollowUp";
import { proposalRecheckQuestion, runConfirmationFastPath } from "../../supabase/functions/_shared/agent/core/ConfirmationFastPath";
import { SCENARIOS } from "../../supabase/functions/_shared/synthetic/scenarios.mjs";

const payload = {
  debt_id: "d-emprestimo", amount: 450, account_id: "a-1", paid_at: "2026-12-28", installments_covered: 1,
  evidence_ref: { channel: "whatsapp", kind: "debt_overdue", version: "proposed_action.v1" },
};
const base = { kind: "debt_payment", payload, draft_debt_name: "Empréstimo pessoal", other_debt_names: ["Financiamento moto"] };
const follow = (text: string) => classifyProposalFollowUp({ ...base, text });

describe("a frase que conta que pagou a parcela do aviso confirma o rascunho do aviso", () => {
  it.each([
    "paguei a parcela do empréstimo pessoal hoje",
    "Paguei a parcela do emprestimo pessoal",
    "Bom dia! Desculpa incomodar, mas paguei a parcela do empréstimo pessoal hoje É pra eu me organizar melhor.",
    "já paguei essa parcela",
    "já paguei essa parcela rápido pfv",
    "já paguei",
    "paguei hoje",
    "ja ta pago",
    "já fiz o pagamento",
    "paguei os 450",
    "paguei R$ 450,00 do empréstimo pessoal",
    "paguei a parcela do empréstimo pesoal", // erro de digitação no nome
    "já pauei essa parcela",                  // erro de digitação no verbo (bateria de 28/12, estilo "erros")
    "ja pagei",
    "pgauei a parcela do empréstimo pessoal",
    "já quitie essa parcela",
  ])("%s → confirma", (text) => {
    expect(follow(text)).toBe("confirm");
  });

  it.each([
    "Bom dia! Desculpa incomodar, mas já paguei essa parcela É pra eu me organizar melhor.",
    "paguei a parcela do carro",
  ])("%s → pergunta de novo, sem gravar", (text) => {
    expect(follow(text)).toBe("ask");
  });

  it.each([
    "paguei o aluguel hoje",                     // outra coisa, sem pista de parcela
    "paguei a parcela do financiamento moto",    // outra dívida da pessoa
    "paguei 300 da parcela",                     // outro valor
    "paguei a parcela ontem",                    // outro dia (o rascunho registra hoje)
    "ainda não paguei",                          // negação
    "não consegui pagar essa parcela",
    "vou pagar amanhã",                          // futuro
    "quanto falta pagar?",                       // pergunta
    "quanto eu paguei esse mês",
    "sim",                                       // é do vocabulário de confirmação, não daqui
    "gastei 60 na farmácia",
    "pague essa parcela",                        // forma real do verbo que não diz que pagou
    "já pauei o aluguel",                        // verbo com erro, mas outra coisa sem pista de parcela
  ])("%s → não é resposta ao aviso", (text) => {
    expect(follow(text)).toBe("unrelated");
  });

  it("só vale para o pagamento de dívida montado por aviso", () => {
    expect(classifyProposalFollowUp({ ...base, kind: "transaction_delete", text: "já paguei" })).toBe("unrelated");
  });

  it("nome da dívida: todas as palavras, com um erro de digitação nas longas", () => {
    expect(mentionsName("paguei a do empréstimo pessoal", "Empréstimo pessoal")).toBe(true);
    expect(mentionsName("paguei o empréstimo", "Empréstimo pessoal")).toBe(false);
    expect(mentionsName("paguei o celular", "Celular")).toBe(true);
  });
});

describe("a pergunta de novo diz o que será gravado", () => {
  it("usa o resumo do rascunho", () => {
    expect(proposalRecheckQuestion("Registrar o pagamento da parcela de “Empréstimo pessoal” em R$ 450,00, saindo de Conta corrente."))
      .toBe("Pra eu não errar: registro o pagamento da parcela de “Empréstimo pessoal” em R$ 450,00, saindo de Conta corrente?");
  });
});

/** Supabase falso com tabelas: pending_confirmations e debts. */
function fakeSb() {
  const tables: Record<string, any[]> = {
    pending_confirmations: [{
      id: "p1", kind: "debt_payment", payload: { ...payload }, created_at: new Date().toISOString(),
      summary_text: "Registrar o pagamento da parcela de “Empréstimo pessoal” em R$ 450,00, saindo de Conta corrente.",
      status: "pending", expires_at: new Date(Date.now() + 3_600_000).toISOString(), user_id: "u1", conversation_id: "c1",
    }],
    debts: [
      { id: "d-emprestimo", name: "Empréstimo pessoal", status: "active", user_id: "u1" },
      { id: "d-moto", name: "Financiamento moto", status: "active", user_id: "u1" },
    ],
  };
  const rpcCalls: string[] = [];
  const client: any = {
    from(table: string) {
      const filters: Array<(r: any) => boolean> = [];
      let patch: any = null;
      const q: any = {
        select() { return q; },
        update(p: any) { patch = p; return q; },
        eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return q; },
        neq(c: string, v: unknown) { filters.push((r) => r[c] !== v); return q; },
        gt(c: string, v: unknown) { filters.push((r) => new Date(r[c]).getTime() > new Date(String(v)).getTime()); return q; },
        in(c: string, v: unknown[]) { filters.push((r) => v.includes(r[c])); return q; },
        order() { return q; },
        limit() { return q; },
        _run() {
          const out = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
          if (patch) out.forEach((r) => Object.assign(r, patch));
          return out;
        },
        maybeSingle() { return Promise.resolve({ data: q._run()[0] ?? null, error: null }); },
        single() { return Promise.resolve({ data: q._run()[0] ?? null, error: null }); },
        then(resolve: any, reject: any) { return Promise.resolve({ data: q._run(), error: null }).then(resolve, reject); },
      };
      return q;
    },
    rpc(name: string) {
      rpcCalls.push(name);
      return Promise.resolve({ data: { ok: true, result: { transaction_id: "tx-1", debt_payment_id: "dp-1" } }, error: null });
    },
    tables, rpcCalls,
  };
  return client;
}

const run = (sb: any, text: string) =>
  runConfirmationFastPath(sb, { user_id: "u1", conversation_id: "c1", inbound_message_id: null, text });

describe("fast path: o rascunho do aviso sobrevive à resposta que fala dele", () => {
  it("'paguei a parcela do empréstimo pessoal hoje' executa o rascunho do aviso", async () => {
    const sb = fakeSb();
    const out = await run(sb, "paguei a parcela do empréstimo pessoal hoje");
    expect(out.handled).toBe(true);
    expect(out.act).toBe("confirm");
    expect(sb.rpcCalls.length).toBeGreaterThan(0);
  });

  it("frase longa sem o nome: pergunta de novo e mantém o rascunho vivo para o 'sim'", async () => {
    const sb = fakeSb();
    const out = await run(sb, "Bom dia! Desculpa incomodar, mas já paguei essa parcela É pra eu me organizar melhor.");
    expect(out).toMatchObject({ handled: true, reply_kind: "question" });
    expect(out.reply).toContain("Empréstimo pessoal");
    expect(sb.tables.pending_confirmations[0].status).toBe("pending");
    expect(sb.rpcCalls).toEqual([]);
  });

  it("outro assunto: o aviso expira como antes e nada é gravado", async () => {
    const sb = fakeSb();
    const out = await run(sb, "paguei o aluguel hoje");
    expect(out.handled).toBe(false);
    expect(sb.tables.pending_confirmations[0].status).toBe("expired");
    expect(sb.rpcCalls).toEqual([]);
  });
});

describe("bateria", () => {
  it("L01 manda o 'sim' sem enfeite de estilo (o enfeite virava uma frase que ninguém escreve)", () => {
    const l01 = SCENARIOS.find((s: any) => s.id === "L01");
    expect(l01.turns({})[1]).toEqual({ text: "sim" });
  });
});

// Bateria depois do PR 612: o fast path estava certo, mas o turno nunca chegava nele. A arquitetura V2 só desvia para o
// caminho de confirmação quando a frase é sim/não/ambígua; "já paguei essa parcela" é "unrelated" para o vocabulário e
// seguia direto para o interpretador. A rota agora pergunta ao ProposalFollowUp antes de decidir.
import { readFileSync } from "node:fs";
describe("a rota V2 leva a resposta ao aviso até o fast path", () => {
  const v2 = readFileSync("supabase/functions/_shared/agent/core/AgentCoreV2.ts", "utf8");
  it("consulta o ProposalFollowUp quando há rascunho e a frase não é sim/não", () => {
    expect(v2).toMatch(/import \{ proposalFollowUpOf \} from "\.\/ConfirmationFastPath\.ts"/);
    expect(v2).toMatch(/pending && confirmationAct === "unrelated"\s*\?\s*\(await proposalFollowUpOf\(/);
    expect(v2).toMatch(/proposalFollowUp !== "unrelated"\)\) \{\s*return await handleLegacyTurn\(input\)/);
  });
  it("o caminho legado (AgentCore) roda o fast path de confirmação", () => {
    expect(readFileSync("supabase/functions/_shared/agent/core/AgentCore.ts", "utf8")).toMatch(/runConfirmationFastPath\(sb,/);
  });
});

describe("erro de digitação só no verbo de pagamento", () => {
  it("corrige o verbo e deixa o resto da frase como está", () => {
    expect(fixPaidVerbTypos("ja pauei essa parcela")).toBe("ja paguei essa parcela");
    expect(fixPaidVerbTypos("pague essa parcela")).toBe("pague essa parcela");
    expect(fixPaidVerbTypos("quero pagar a parcela")).toBe("quero pagar a parcela");
    expect(fixPaidVerbTypos("ja pagou")).toBe("ja pagou");
  });
});
