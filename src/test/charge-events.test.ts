import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { detectDuplicateCharges, merchantKey, type ChargeRow } from "@/lib/engine/chargeEvents";
import { proposeActionFor } from "@/lib/engine/proposedAction";
import { pyramidLevel } from "@/lib/engine/communicationPyramid";
import { duplicateChargeSituation, chargeEventSituations } from "../../supabase/functions/_shared/proactive/chargeEventSituations";
import { bypassesCap, pillarOf } from "../../supabase/functions/_shared/proactive/pillars";

const now = new Date("2026-12-01T15:00:00Z");
const tx = (over: Partial<ChargeRow> = {}): ChargeRow => ({
  id: "t1", description: "MP *BLACKZONE", merchant_name: "MP Blackzone", amount: 50, occurred_at: "2026-11-30",
  created_at: "2026-11-30T20:00:00Z", origin: "agent", credit_card_id: "card1", account_id: null, version: 1,
  installments_total: 1, movement_kind: "transaction", type: "expense", status: "confirmed", ...over,
});

describe("cobrança duplicada (casos reais calibrados)", () => {
  it("registrado na conversa e depois importado do extrato = duplicata (o mais novo é o suspeito)", () => {
    const pairs = detectDuplicateCharges([tx(), tx({ id: "t2", origin: "import", created_at: "2026-12-01T10:00:00Z" })], now);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ reason: "cross_channel", keep: { id: "t1" }, duplicate: { id: "t2" }, amount: 50 });
  });
  it("lançado à mão um dia depois, por outro caminho, também conta", () => {
    const pairs = detectDuplicateCharges([tx({ occurred_at: "2026-11-29" }), tx({ id: "t2", origin: "manual", occurred_at: "2026-11-30", created_at: "2026-12-01T09:00:00Z" })], now);
    expect(pairs).toHaveLength(1);
  });
  it("dois Pix iguais no MESMO extrato importado são legítimos", () => {
    const at = "2026-12-01T10:00:00Z";
    expect(detectDuplicateCharges([tx({ origin: "import", created_at: at }), tx({ id: "t2", origin: "import", created_at: at })], now)).toEqual([]);
  });
  it("duas compras pelo mesmo canal em momentos distantes são legítimas; lançar duas vezes em minutos não", () => {
    expect(detectDuplicateCharges([tx({ created_at: "2026-11-30T10:00:00Z" }), tx({ id: "t2", created_at: "2026-12-01T10:00:00Z" })], now)).toEqual([]);
    const tap = detectDuplicateCharges([tx({ created_at: "2026-12-01T10:00:00Z" }), tx({ id: "t2", created_at: "2026-12-01T10:04:00Z" })], now);
    expect(tap).toMatchObject([{ reason: "double_tap", duplicate: { id: "t2" } }]);
  });
  it("valor diferente, lugar diferente, mais de 1 dia, parcela, transferência, divisão ou valor pequeno: nada", () => {
    const fresh = { id: "t2", origin: "import", created_at: "2026-12-01T10:00:00Z" };
    expect(detectDuplicateCharges([tx(), tx({ ...fresh, amount: 50.01 })], now)).toEqual([]);
    expect(detectDuplicateCharges([tx(), tx({ ...fresh, merchant_name: "Outro", description: "Outro" })], now)).toEqual([]);
    expect(detectDuplicateCharges([tx({ occurred_at: "2026-11-27" }), tx({ ...fresh })], now)).toEqual([]);
    expect(detectDuplicateCharges([tx({ installments_total: 3 }), tx({ ...fresh, installments_total: 3 })], now)).toEqual([]);
    expect(detectDuplicateCharges([tx({ shared_expense_id: "s" }), tx({ ...fresh })], now)).toEqual([]);
    expect(detectDuplicateCharges([tx({ amount: 12 }), tx({ ...fresh, amount: 12 })], now)).toEqual([]);
    expect(detectDuplicateCharges([tx({ settles_card_id: "c" }), tx({ ...fresh, settles_card_id: "c" })], now)).toEqual([]);
    expect(detectDuplicateCharges([tx(), tx({ ...fresh, refund_of_transaction_id: "r" })], now)).toEqual([]);
  });
  it("só avisa o que acabou de entrar (o mais novo do par nas últimas 24 h)", () => {
    expect(detectDuplicateCharges([tx({ created_at: "2026-11-29T08:00:00Z" }), tx({ id: "t2", origin: "import", created_at: "2026-11-29T10:00:00Z" })], now)).toEqual([]);
  });
  it("chave do estabelecimento ignora acento, caixa e pontuação", () => {
    expect(merchantKey({ merchant_name: "Padaria São João!", description: null })).toBe(merchantKey({ merchant_name: "PADARIA SAO JOAO", description: null }));
  });
});

describe("aviso e ação pronta", () => {
  const pair = detectDuplicateCharges([tx(), tx({ id: "t2", origin: "import", created_at: "2026-12-01T10:00:00Z", version: 3 })], now)[0];
  const situation = duplicateChargeSituation(pair, { as_of: "2026-12-01" });
  it("texto diz valor, datas e por onde cada um entrou; uma vez por duplicata", () => {
    expect(situation.body).toMatch(/MP Blackzone de R\$\s?50,00 aparece em 30\/11 \(registrado na conversa com o Nino\) e de novo no mesmo dia \(importado do extrato\)/);
    expect(situation.fingerprint).toBe("charge_events.v1:duplicate:t2");
    expect(situation.route).toBe("/app/lancamentos/t2");
  });
  it("é P0 (sai mesmo com o limite do dia) e do pilar Proteger", () => {
    expect(pyramidLevel({ kind: "duplicate_charge" })).toBe("P0");
    expect(pillarOf("duplicate_charge")).toBe("proteger");
    expect(bypassesCap(situation)).toBe(true);
  });
  it("ação pronta exclui só o lançamento mais novo, com a versão conferida", () => {
    const action = proposeActionFor({ kind: situation.communication_kind, evidence: situation.evidence }, "2026-12-01");
    expect(action).toMatchObject({
      action_kind: "transaction.delete", confirmation_kind: "transaction_delete",
      payload: { transaction_id: "t2", expected_version: 3, scope: "one" },
    });
    expect(action?.confirm_text).toMatch(/responda \*sim\* que eu excluo o lançamento de R\$\s?50,00 de 30\/11/);
  });
  it("nenhum par = nenhum aviso", () => {
    expect(chargeEventSituations([tx()], { as_of: "2026-12-01" }, now)).toEqual([]);
  });
});

describe("ligações do A3 (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("pipeline só roda com a bandeira da pessoa e nunca derruba a rodada", () => {
    const src = read("supabase/functions/_shared/proactive/pipeline.ts");
    expect(src).toMatch(/flagOn\("proactive_events_v1"\)/);
    // A bandeira forçada só vale em simulação (persist=false): nunca liga nada de verdade.
    expect(src).toMatch(/const forced = new Set\(persist \? \[\] : \(opts\.forceFlags \?\? \[\]\)\)/);
    expect(src).toMatch(/m\.isEnabled\(name as never, userId\)/);
    expect(src).toMatch(/loadRecentCharges\(sb, userId, ctx\.as_of\)\.catch/);
  });
  it("catálogo libera WhatsApp e o texto não passa pela camada de linguagem", () => {
    expect(read("supabase/migrations/20261201230000_proactive_events.sql")).toMatch(/'duplicate_charge', 'Cobrança duplicada'[\s\S]*ARRAY\['app', 'whatsapp'\]/);
    expect(read("supabase/functions/_shared/agent/narrative/TonePolicy.ts")).toMatch(/"duplicate_charge"/);
  });
});
