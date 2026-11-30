/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures parciais de Supabase */
import { describe, expect, it } from "vitest";
import { analyze_spending } from "../../supabase/functions/_shared/agent/tools.ts";
import { buildPeriodReview, type PeriodReviewInput } from "../../supabase/functions/_shared/agent/v3/PeriodReviewV3";

// Caso real (balanço de 23 a 29/11/2026): Claude Code comprado no cartão em 24/11, fatura de dezembro, ficou fora;
// "Sobrou R$ 6.701,28" sem descontar R$ 1.322,57 de dívidas pagas e R$ 334,88 de previdência.
let n = 0;
const tx = (over: Record<string, unknown>) => ({
  id: `t${++n}`, account_id: "acc1", category_id: "cat-ass", type: "expense", status: "confirmed", amount: 100,
  occurred_at: "2026-11-24", description: "x", payment_method: "account", credit_card_id: null, movement_kind: "transaction",
  competence_date: null, economic_competence_date: null, refund_of_transaction_id: null, transfer_group_id: null, settles_card_id: null, purchase_date: null,
  ...over,
} as any);
function fakeSb(rows: any[]) {
  const tables: Record<string, any[]> = { transactions: rows, categories: [{ id: "cat-ass", name: "Assinaturas", user_id: null, type: "expense" }] };
  return {
    from: (table: string) => {
      const data = tables[table] ?? [];
      const q: any = {
        select: () => q, eq: () => q, gte: () => q, lte: () => q, order: () => q, in: () => q, or: () => q, is: () => q,
        range: (a: number, b: number) => Promise.resolve({ data: data.slice(a, b + 1), error: null }),
        then: (res: any) => Promise.resolve({ data, error: null }).then(res),
      };
      return q;
    },
  };
}
const rows = [
  tx({ amount: 129.9, description: "Claude Code", payment_method: "credit_card", credit_card_id: "card1", purchase_date: "2026-11-24", competence_date: "2026-12-01" }),
  tx({ amount: 51.9, description: "Netflix" }),
  tx({ amount: 500, description: "Pagamento de dívida: Celular", movement_kind: "debt_payment", category_id: null }),
  tx({ amount: 334.88, description: "Previdência", movement_kind: "investment_application", category_id: null }),
  tx({ amount: 1004.79, description: "Pagamento de fatura", movement_kind: "card_payment", category_id: null }),
];
const ctx = { sb: fakeSb(rows), user_id: "u1" } as any;
const week = { from: "2026-11-23", to: "2026-11-29", metric: "expense" as const, view: "breakdown" as const };

describe("Balanço: compra no cartão pela data da compra e saídas fora do consumo", () => {
  it("base de compra conta o cartão no dia da compra; a padrão segue a fatura", async () => {
    const purchase: any = await analyze_spending(ctx, { ...week, date_basis: "purchase" });
    expect(purchase.result.total_metric).toBe(181.8);
    const competence: any = await analyze_spending(ctx, week);
    expect(competence.result.total_metric).toBe(51.9);
  });

  it("separa dívidas pagas e aplicações (fatura do cartão não entra em nenhuma)", async () => {
    const out: any = await analyze_spending(ctx, { ...week, date_basis: "purchase" });
    expect(out.result.outflows).toEqual({ debt_payments: { total: 500, count: 1 }, investments: { total: 334.88, count: 1 } });
  });

  it("o balanço mostra dívidas e guardado e o 'Sobrou' desconta os dois", () => {
    const input: PeriodReviewInput = {
      today: "2026-11-30", period: { from: "2026-11-23", to: "2026-11-29", kind: "week" },
      expense: { total: 2738.71, categories: [{ name: "Dízimo", value: 931 }] }, income: { total: 9309.87, categories: [{ name: "Salário", value: 9309.87 }] },
      debt_paid: 1322.57, invested: 334.88,
      comparison: null, income_baseline: null, ceilings: [], upcoming: [], donation_goal_names: [], savings_goals: [],
    };
    const review = buildPeriodReview(input);
    const text = review.blocks.replace(/ /g, " ");
    expect(text).toContain("*Dívidas pagas:* R$ 1.322,57");
    expect(text).toContain("*Guardado:* R$ 334,88");
    expect(text).toContain("*Sobrou:* R$ 4.913,71");
    expect(review.facts).toMatchObject({ result: 4913.71, debt_paid: 1322.57, invested: 334.88 });
  });

  it("sem dívidas nem aplicações, o texto fica como antes", () => {
    const review = buildPeriodReview({
      today: "2026-11-30", period: { from: "2026-11-23", to: "2026-11-29" },
      expense: { total: 100, categories: [] }, income: { total: 300, categories: [] },
      comparison: null, income_baseline: null, ceilings: [], upcoming: [], donation_goal_names: [], savings_goals: [],
    });
    expect(review.blocks).not.toContain("Dívidas pagas");
    expect(review.blocks.replace(/ /g, " ")).toContain("*Sobrou:* R$ 200,00");
  });
});
