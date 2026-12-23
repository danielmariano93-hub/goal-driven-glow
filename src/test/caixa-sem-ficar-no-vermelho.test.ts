// "Sem ficar no vermelho": a resposta que AFASTA o risco ("seu caixa não fica negativo")
// era barrada pelo gate como se afirmasse caixa negativo, e a pessoa recebia uma recusa
// falando de "comparação". Aqui: só a afirmação é barrada; a negação passa; e a recusa
// honesta de uma leitura que não é comparação não fala em comparação.
import { describe, expect, it } from "vitest";
import { affirmsNegativeCash, groundReply } from "../../supabase/functions/_shared/agent/core/GroundingGateV3";
import { buildEvidenceClaims } from "../../supabase/functions/_shared/agent/core/EvidenceClaims";
import {
  PROTECTED_ENGINE_FAILURE_REPLY, READ_ENGINE_FAILURE_REPLY,
} from "../../supabase/functions/_shared/agent/core/ProtectedAnalyticalRouting";

const ir = {
  version: "financial_query_ir.v2", intent: "lookup",
  queries: [{ id: "q1", metric: "balance", operation: "forecast", filters: [], group_by: [], limit: null, depends_on: [] }],
  period: { from: "2026-12-23", to: "2026-12-23", label: "hoje" }, comparison_period: null, assumptions: [],
  needs_clarification: [], completeness_targets: [], source: "llm", unsupported_reason: null,
};
const positiveProjection = {
  available_today: 4116.4, horizon_days: 30, first_negative_date: null, lowest_balance: 4116.4,
  lowest_date: "2026-12-23", days: [],
};
const claims = buildEvidenceClaims(ir as never, {
  outcomes: [{ query_id: "q1", status: "ok", engine: "explain_cash_projection", args: {}, result: positiveProjection }],
} as never);
const negativeCash = (reply: string) =>
  groundReply({ reply, claims }).violations.filter((v) => v.detail === "negative_cash_not_in_evidence");

describe("caixa negativo: só a afirmação é barrada", () => {
  it("frases que negam ou afastam o risco passam", () => {
    for (const reply of [
      "Depois de pagar a fatura, seu caixa não fica negativo: continuam R$ 4.116,40.",
      "Seu saldo continua positivo, sem risco de ficar no vermelho.",
      "O saldo projetado não entra no vermelho até 31/12.",
      "Você não ficou no vermelho neste mês.",
    ]) {
      expect(affirmsNegativeCash(reply), reply).toBe(false);
      expect(negativeCash(reply), reply).toEqual([]);
    }
  });
  it("afirmar caixa negativo com saldo positivo na evidência continua barrado", () => {
    for (const reply of [
      "Seu caixa ficou negativo neste mês.",
      "Em 28/12 o saldo fica negativo.",
      "Você ficou no vermelho.",
      "O saldo não é alto. Em 28/12 o caixa fica negativo.",
    ]) {
      expect(affirmsNegativeCash(reply), reply).toBe(true);
      expect(negativeCash(reply).length, reply).toBe(1);
    }
  });
});

describe("recusa honesta fala da pergunta certa", () => {
  it("leitura que não é comparação não menciona comparação", () => {
    expect(READ_ENGINE_FAILURE_REPLY).not.toMatch(/compar/i);
    expect(PROTECTED_ENGINE_FAILURE_REPLY).toMatch(/compara/i);
  });
});
