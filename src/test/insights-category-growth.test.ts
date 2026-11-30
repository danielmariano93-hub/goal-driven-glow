import { describe, expect, it } from "vitest";
import { computeBehavioralSignals } from "../../supabase/functions/_shared/insights/facts";

// Casos reais de 30/11/2026: "Energia subiu neste mês" (duas contas de luz caíram em novembro) e
// "Vestuário R$ 170 contra R$ 90" (a compra de outubro foi parcelada). Mais o caso que deve continuar avisando.
const tx = (id: string, occurred_at: string, amount: number, category_id: string, extra: Record<string, unknown> = {}) => ({
  id, occurred_at, amount, category_id, type: "expense", status: "confirmed", movement_kind: "transaction",
  transfer_group_id: null, settles_card_id: null, description: id, account_id: "a", payment_method: "account", credit_card_id: null, ...extra,
});
const names = new Map([["luz", "Energia"], ["roupa", "Vestuário"], ["lazer", "Lazer"]]);
const TODAY = new Date("2026-11-30T12:00:00-03:00");

describe("Insight 'categoria subiu neste mês'", () => {
  it("conta fixa (luz) não vira alerta de hábito, mesmo com duas contas no mês", () => {
    const s = computeBehavioralSignals([
      tx("enel-out", "2026-10-01", 215.09, "luz"), tx("enel-1", "2026-11-05", 213.54, "luz"), tx("enel-2", "2026-11-24", 224.93, "luz"),
    ] as any, names, [], [], TODAY);
    expect(s.category_growth).toBeNull();
  });

  it("parcela 2 de compra antiga não infla o mês, e os valores do texto são os mesmos da escolha", () => {
    const card = { payment_method: "credit_card", credit_card_id: "c", installments_total: 2, purchase_group_id: "renner", purchase_date: "2026-10-10" };
    const s = computeBehavioralSignals([
      tx("renner-1", "2026-10-10", 89.95, "roupa", { ...card, installment_number: 1, competence_date: "2026-10-01" }),
      tx("renner-2", "2026-11-10", 89.95, "roupa", { ...card, installment_number: 2, competence_date: "2026-11-01" }),
      tx("lazer-out", "2026-10-12", 100, "lazer"), tx("lazer-nov", "2026-11-12", 180, "lazer"),
    ] as any, names, [], [], TODAY);
    expect(s.category_growth).toEqual({ name: "Lazer", growth_pct: 80, current: 180, previous: 100 });
  });

  it("compara com os mesmos dias do mês anterior", () => {
    const mid = new Date("2026-11-15T12:00:00-03:00");
    const s = computeBehavioralSignals([
      tx("lazer-out-1", "2026-10-05", 100, "lazer"), tx("lazer-out-2", "2026-10-25", 500, "lazer"), tx("lazer-nov", "2026-11-10", 200, "lazer"),
    ] as any, names, [], [], mid);
    expect(s.category_growth).toMatchObject({ name: "Lazer", current: 200, previous: 100 });
  });
});
