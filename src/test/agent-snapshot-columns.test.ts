import { describe, expect, it } from "vitest";

// O snapshot do agente (avisos da Home, WhatsApp, ferramentas do Nino) e o da Home precisam ler as mesmas
// colunas contábeis. Faltando as de parcela, a meta somava parcelas de compras antigas (Transporte +R$ 779).
import { AGENT_TRANSACTION_SELECT } from "../../supabase/functions/_shared/engine/metrics";
const agent = new Set(AGENT_TRANSACTION_SELECT.split(","));

describe("Snapshot do agente lê as colunas contábeis", () => {
  it("tem tudo que a detecção de parcelas antigas e as metas usam", () => {
    for (const column of ["installment_number", "installments_total", "purchase_group_id", "purchase_date",
      "credit_card_id", "payment_method", "competence_date", "economic_competence_date", "installment_anticipated",
      "refund_of_transaction_id", "movement_kind", "settles_card_id", "transfer_group_id", "status"]) {
      expect(agent.has(column), column).toBe(true);
    }
  });
});
