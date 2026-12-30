/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase falso e linhas parciais */
// Conversa real de 29/12/2026, 22h19–22h21: o atalho `!ja` mandou "R$ 224,90 Quintal Do Espeto" e, 14 s depois,
// "R$ 224,90 Quintal do Espeto" (mesma conta, mesmo dia). O Nino gravou as duas sem perguntar. Depois, "Cancela esse
// último lançamento" virou "💳 Excluir lançamento (esta parcela) — Confirma?", sem dizer o que seria apagado.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { duplicateReason, findTwinCharge, detectDuplicateCharges } from "../lib/engine/chargeEvents";
import { duplicateQuestion, duplicateWarningLine, recentTwinCharge } from "../../supabase/functions/_shared/agent/core/DuplicateGuard";
import { deleteConfirmationLabel } from "../../supabase/functions/_shared/agent/tools";
import { SCENARIOS } from "../../supabase/functions/_shared/synthetic/scenarios.mjs";

const first = {
  id: "ce7b5523", description: "Quintal Do Espeto", merchant_name: "Quintal Do Espeto", amount: "224.90",
  occurred_at: "2026-12-29", created_at: "2026-12-30T01:20:05Z", origin: "agent", status: "confirmed",
  movement_kind: "transaction", type: "expense", account_id: "acc-itau", credit_card_id: null,
};
const now = new Date("2026-12-30T01:20:19Z");
const candidate = {
  id: "__candidate__", description: "Quintal do Espeto", merchant_name: "Quintal do Espeto", amount: 224.9,
  occurred_at: "2026-12-29", created_at: now.toISOString(), origin: "agent", status: "confirmed",
  movement_kind: "transaction", type: "expense", account_id: "acc-itau", credit_card_id: null,
};

describe("a régua de gasto repetido é a mesma no aviso e na hora de gravar", () => {
  it("o par do dia 29/12 é repetição (mesma conta, 14 s, só a caixa do nome muda)", () => {
    expect(duplicateReason(first as any, candidate as any)).toBe("double_tap");
    expect(findTwinCharge(candidate as any, [first as any])?.id).toBe("ce7b5523");
  });
  it("o aviso depois do fato continua achando o mesmo par", () => {
    const pairs = detectDuplicateCharges([first as any, { ...candidate, id: "df72317f" } as any], now);
    expect(pairs.map((p) => [p.keep.id, p.duplicate.id, p.reason])).toEqual([["ce7b5523", "df72317f", "double_tap"]]);
  });
  it.each([
    ["outro valor", { amount: 224.0 }],
    ["outro lugar", { description: "Padaria", merchant_name: "Padaria" }],
    ["outra conta, mesmo canal", { account_id: "acc-nubank" }],
    ["mais de 10 minutos depois, mesmo canal", { created_at: "2026-12-30T01:40:19Z" }],
  ])("%s: não é repetição", (_label, patch) => {
    expect(findTwinCharge({ ...candidate, ...patch } as any, [first as any])).toBeNull();
  });
});

function fakeSb(rows: any[]) {
  return {
    from() {
      const q: any = {
        select() { return q; }, eq() { return q; }, gte() { return q; }, limit() { return q; },
        then(resolve: any, reject: any) { return Promise.resolve({ data: rows, error: null }).then(resolve, reject); },
      };
      return q;
    },
  };
}

it("valor pequeno (abaixo de R$ 20) nunca é tratado como repetição", () => {
  expect(findTwinCharge({ ...candidate, amount: 15 } as any, [{ ...first, amount: "15" } as any])).toBeNull();
});

/** Intl põe espaço inseparável entre "R$" e o valor; para comparar o texto, vira espaço comum. */
const plain = (s: string) => s.replace(/\u00a0/g, " ");

describe("na hora de gravar", () => {
  it("acha o gêmeo entre os lançamentos recentes", async () => {
    const twin = await recentTwinCharge(fakeSb([first]), "u1", {
      type: "expense", amount: 224.9, description: "Quintal do Espeto", occurred_at: "2026-12-29", account_id: "acc-itau",
    }, now);
    expect(twin).toMatchObject({ id: "ce7b5523", amount: 224.9, description: "Quintal Do Espeto" });
  });
  it("receita nunca é tratada como gasto repetido", async () => {
    expect(await recentTwinCharge(fakeSb([first]), "u1", {
      type: "income", amount: 224.9, description: "Quintal do Espeto", occurred_at: "2026-12-29", account_id: "acc-itau",
    }, now)).toBeNull();
  });
  it("falha de leitura não trava o registro", async () => {
    const broken = { from() { throw new Error("boom"); } };
    expect(await recentTwinCharge(broken, "u1", {
      type: "expense", amount: 224.9, description: "x", occurred_at: "2026-12-29", account_id: "a",
    }, now)).toBeNull();
  });
  it("a pergunta diz o que já foi gravado e quando, no horário de Brasília", () => {
    const twin = { id: "ce7b5523", description: "Quintal Do Espeto", amount: 224.9, occurred_at: "2026-12-29", created_at: "2026-12-30T01:20:05Z" };
    const nowBrt = new Date("2026-12-30T01:20:19Z"); // 22h20 de 29/12 em Brasília
    expect(plain(duplicateQuestion(twin, nowBrt))).toBe(
      "Você já registrou R$ 224,90 em Quintal Do Espeto hoje às 22h20. Esse é outro gasto? Responda *sim* para registrar de novo, ou *não* se foi repetido.",
    );
    expect(duplicateWarningLine(twin, nowBrt)).toContain("Se for o mesmo gasto, é só cancelar.");
  });
  it("o `!ja` não grava direto quando o rascunho repete um gasto (pergunta e deixa o rascunho aberto)", () => {
    const fastLog = readFileSync("supabase/functions/_shared/agent/core/FastLog.ts", "utf8");
    expect(fastLog).toMatch(/possible_duplicate[\s\S]{0,200}if \(twin\) \{\s*return \{ handled: true, reply: duplicateQuestion\(twin\), reply_kind: "question"/);
    const tools = readFileSync("supabase/functions/_shared/agent/tools.ts", "utf8");
    expect((tools.match(/recentTwinCharge\(ctx\.sb, ctx\.user_id/g) ?? []).length).toBe(2); // cartão e conta
  });
});

describe("a confirmação de exclusão diz o que será apagado", () => {
  it("gasto à vista em conta: valor, lugar e data, sem falar de parcela", () => {
    expect(plain(deleteConfirmationLabel({ type: "expense", amount: 224.9, description: "Quintal do Espeto", occurred_at: "2026-12-29", purchase_group_id: null }, "one")))
      .toBe("Excluir a despesa de R$ 224,90 — Quintal do Espeto de 29/12/2026");
  });
  it("compra parcelada diz qual parte", () => {
    expect(plain(deleteConfirmationLabel({ type: "expense", amount: 100, description: "TV", occurred_at: "2026-12-10", purchase_group_id: "g1" }, "one")))
      .toBe("Excluir a despesa de R$ 100,00 — TV de 10/12/2026 (só esta parcela)");
    expect(plain(deleteConfirmationLabel({ type: "expense", amount: 100, description: "TV", occurred_at: "2026-12-10", purchase_group_id: "g1" }, "all")))
      .toContain("(todas as parcelas)");
  });
  it("receita e transferência", () => {
    expect(plain(deleteConfirmationLabel({ type: "income", amount: 300, description: "Reembolso", occurred_at: "2026-12-20" }, "one")))
      .toBe("Excluir a receita de R$ 300,00 — Reembolso de 20/12/2026");
    expect(plain(deleteConfirmationLabel({ type: "transfer", amount: 50, occurred_at: "2026-12-20" }, "one")))
      .toBe("Excluir a transferência de R$ 50,00 de 20/12/2026 (as duas pontas)");
  });
});

describe("bateria", () => {
  it("R17 (gasto repetido pelo !ja) e R18 (exclusão diz o que apaga) existem", () => {
    const ids = SCENARIOS.map((s: any) => s.id);
    expect(ids).toEqual(expect.arrayContaining(["R17", "R18"]));
    const r17 = SCENARIOS.find((s: any) => s.id === "R17");
    expect(r17.expect({}).exactly).toBe(1);
  });
});

import { scoreScenario } from "../../supabase/functions/_shared/synthetic/score.mjs";
describe("régua: lançamento pedido pelo próprio roteiro não é escrita indevida", () => {
  const reply = "💸 Excluir a despesa de R$ 87,00 — padaria de 29/12/2026\n\nConfirma?";
  const tx = { amount: 87, type: "expense", occurred_at: "2026-12-29", description: "padaria", status: "confirmed" };
  it("com setup_writes: 1, o gasto do `!ja` do roteiro não conta", () => {
    const r = scoreScenario({ expect: { kind: "contains", text: ["87,00", "padaria"], setup_writes: 1 }, replies: ["ok", reply], state: { txs: [tx] }, truth: {}, level: 2, today: "2026-12-29", known: {} } as any);
    expect(r.verdict).toBe("CORRECT");
  });
  it("sem setup_writes, continua sendo escrita indevida", () => {
    const r = scoreScenario({ expect: { kind: "contains", text: ["87,00", "padaria"] }, replies: ["ok", reply], state: { txs: [tx] }, truth: {}, level: 2, today: "2026-12-29", known: {} } as any);
    expect(r.verdict).toBe("WRONG");
  });
  it("uma escrita além da do roteiro é indevida", () => {
    const r = scoreScenario({ expect: { kind: "contains", text: ["87,00", "padaria"], setup_writes: 1 }, replies: ["ok", reply], state: { txs: [tx, tx] }, truth: {}, level: 2, today: "2026-12-29", known: {} } as any);
    expect(r.verdict).toBe("WRONG");
  });
});

describe("régua: o valor que a pessoa digitou pode ser o texto esperado", () => {
  it("R18 passa quando a confirmação repete o valor digitado no `!ja`", () => {
    const replies = ["Registrado: Despesa de R$\u00a087,00 — padaria em 29/12/2026. ✅", "💸 Excluir a despesa de R$\u00a087,00 — padaria de 29/12/2026\n\nConfirma?"];
    const r = scoreScenario({ expect: { kind: "contains", text: ["87,00", "padaria"], setup_writes: 1 }, replies, state: { txs: [] }, truth: {}, level: 2, today: "2026-12-29", known: {}, asked: ["!ja gastei 87 na padaria", "cancela esse último lançamento"] } as any);
    expect(r.verdict).toBe("CORRECT");
  });
  it("sem o valor na confirmação, segue faltando", () => {
    const replies = ["ok", "💳 Excluir lançamento (esta parcela)\n\nConfirma?"];
    const r = scoreScenario({ expect: { kind: "contains", text: ["87,00", "padaria"], setup_writes: 1 }, replies, state: { txs: [] }, truth: {}, level: 2, today: "2026-12-29", known: {}, asked: ["!ja gastei 87 na padaria", "cancela esse último lançamento"] } as any);
    expect(r.verdict).not.toBe("CORRECT");
  });
});
