// Rodada de 26/12, R12 (pergunta fixa que passava em 21/12): "gastei 60 na faarmácia hoje" virou "foi um gasto
// ou um recebimento?" porque as duas leituras do intérprete divergiram só no nome com erro de digitação
// ("faarmácia" x "farmácia"). Depois, ao "sim", o Nino respondeu "Beleza, já corrigi para R$ 45 na farmácia"
// sem nenhum lançamento existir. Duas correções: o mesmo nome com uma letra trocada é o mesmo estabelecimento,
// e uma resposta de conversa nunca diz que gravou algo.
import { describe, expect, it } from "vitest";
import { sameMerchantName } from "../../supabase/functions/_shared/agent/v3/SemanticComparatorV3";
import { claimsCompletedWrite, NO_WRITE_HAPPENED_REPLY } from "../../supabase/functions/_shared/agent/core/WriteClaimGuard";

describe("o mesmo estabelecimento com uma letra errada", () => {
  it("'faarmácia' e 'farmácia' são o mesmo lugar", () => {
    expect(sameMerchantName("faarmácia", "farmácia")).toBe(true);
    expect(sameMerchantName("padraia", "padaria")).toBe(true);
    expect(sameMerchantName("Drogrsil", "Drogasil")).toBe(true);
  });
  it("estabelecimentos diferentes continuam diferentes", () => {
    expect(sameMerchantName("Uber", "99")).toBe(false);
    expect(sameMerchantName("Uber", "Ubex")).toBe(false);
    expect(sameMerchantName("Carrefour", "Extra")).toBe(false);
  });
});

describe("conversa não diz que gravou", () => {
  it("reconhece a frase de 26/12 e as parecidas", () => {
    expect(claimsCompletedWrite("💸 Beleza, já corrigi para *R$ 45* na farmácia.")).toBe(true);
    expect(claimsCompletedWrite("Pronto, anotei aqui!")).toBe(true);
    expect(claimsCompletedWrite("Já está registrado ✅")).toBe(true);
  });
  it("não confunde negação, pergunta ou fala da pessoa com gravação", () => {
    expect(claimsCompletedWrite("Ainda não registrei nada.")).toBe(false);
    expect(claimsCompletedWrite("Quer que eu registre?")).toBe(false);
    expect(claimsCompletedWrite("Você corrigiu o valor para 45.")).toBe(false);
    expect(claimsCompletedWrite(NO_WRITE_HAPPENED_REPLY)).toBe(false);
  });
});

import { compareSemanticSignaturesV3, semanticSignatureV3 } from "../../supabase/functions/_shared/agent/v3/SemanticComparatorV3";

describe("as duas leituras do registro concordam quando só o erro de digitação muda", () => {
  const t = (slots: Record<string, string>) => ({
    version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request", canonical_request: "x", inherit_topic: false, references: [],
    tasks: [{ kind: "financial_write", family: "financial.write", action: "transaction.create", slots }],
  } as never);
  const same = (a: any, b: any) => compareSemanticSignaturesV3(semanticSignatureV3(a), semanticSignatureV3(b)).semantic_match;
  it("'faarmácia' x 'farmácia' com o mesmo valor: concordam (antes virava 'foi um gasto ou um recebimento?')", () => {
    expect(same(t({ amount: "60", merchant: "faarmácia", date: "hoje" }), t({ amount: "60", merchant: "farmácia", date: "hoje" }))).toBe(true);
  });
  it("valor diferente continua bloqueando", () => {
    expect(same(t({ amount: "60", merchant: "faarmácia" }), t({ amount: "45", merchant: "farmácia" }))).toBe(false);
  });
});
