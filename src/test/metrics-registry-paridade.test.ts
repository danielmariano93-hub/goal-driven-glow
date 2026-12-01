/* eslint-disable @typescript-eslint/no-explicit-any -- banco em memória para os motores */
// Fase 4b: contrato de paridade. Home (computeMonthlyTotals), Nino (analyze_spending, spending_aggregate) e os
// indicadores de dia precisam dar EXATAMENTE o valor do registro de métricas na mesma base de data. Os lançamentos
// abaixo cobrem os casos que já fizeram telas divergirem.
import { describe, expect, it } from "vitest";
import { metricDate, periodFlows, sumMetric } from "@/lib/engine/metricsRegistry";
import { computeBehavioralExpense, computeDayLevelExpense, computeMonthlyTotals } from "@/lib/engine/facts";
import { analyze_spending } from "../../supabase/functions/_shared/agent/tools";
import { spending_aggregate } from "../../supabase/functions/_shared/agent/engineToolsImpl";
import { toLedger } from "../../supabase/functions/_shared/insights/executive/load";

const U = "u1";
let n = 0;
const tx = (over: Record<string, unknown>) => ({
  id: `t${++n}`, user_id: U, account_id: "acc", category_id: "cat-merc", type: "expense", status: "confirmed", amount: 100,
  occurred_at: "2026-10-10", description: "x", transfer_group_id: null, payment_method: "pix", credit_card_id: null,
  settles_card_id: null, movement_kind: "transaction", refund_of_transaction_id: null, competence_date: null,
  economic_competence_date: null, installment_anticipated: false, installment_number: null, installments_total: null,
  purchase_date: null, purchase_group_id: null, investment_id: null, created_at: "2026-10-10T12:00:00Z", ...over,
} as any);

const ROWS = [
  tx({ amount: 250 }),                                                                    // pix comum em outubro
  tx({ amount: 300, payment_method: "credit_card", credit_card_id: "card", occurred_at: "2026-10-28", competence_date: "2026-11-01" }), // compra no fim de out, fatura de nov
  tx({ amount: 120, payment_method: "credit_card", credit_card_id: "card", occurred_at: "2026-08-15", competence_date: "2026-10-01", installment_number: 3, installments_total: 4, purchase_group_id: "g1" }), // parcela antiga
  tx({ amount: 120, payment_method: "credit_card", credit_card_id: "card", occurred_at: "2026-10-05", competence_date: "2026-10-01", installment_number: 2, installments_total: 2, purchase_group_id: "g2", economic_competence_date: "2026-11-01", installment_anticipated: true }), // parcela antecipada
  tx({ amount: 40, type: "income", movement_kind: "refund", refund_of_transaction_id: "t1", occurred_at: "2026-10-12" }), // estorno abate
  tx({ amount: 900, settles_card_id: "card", movement_kind: "card_payment", occurred_at: "2026-10-09" }), // pagamento de fatura
  tx({ amount: 500, transfer_group_id: "tg", type: "expense", occurred_at: "2026-10-03" }),            // transferência
  tx({ amount: 700, movement_kind: "investment_application", investment_id: "inv", occurred_at: "2026-10-04" }), // investimento
  tx({ amount: 80, status: "pending", occurred_at: "2026-10-20" }),                                     // pendente
  tx({ amount: 5000, type: "income", category_id: "cat-sal", occurred_at: "2026-10-05" }),              // salário
  tx({ amount: 60, occurred_at: "2026-11-02" }),                                                        // novembro
];

function fakeSb(rows: any[]) {
  const tables: Record<string, any[]> = {
    transactions: rows, credit_cards: [{ id: "card", name: "Cartão", closing_day: 25, due_day: 1, active: true }],
    accounts: [{ id: "acc", name: "Conta" }], merchant_aliases: [],
    categories: [{ id: "cat-merc", name: "Mercado", user_id: null, type: "expense" }, { id: "cat-sal", name: "Salário", user_id: null, type: "income" }],
  };
  return {
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      let data = [...(tables[table] ?? [])];
      const q: any = {
        select: () => q, eq: (c: string, v: any) => { data = data.filter((r) => r[c] === v); return q; },
        gte: (c: string, v: any) => { data = data.filter((r) => r[c] != null && r[c] >= v); return q; },
        lte: (c: string, v: any) => { data = data.filter((r) => r[c] != null && r[c] <= v); return q; },
        lt: (c: string, v: any) => { data = data.filter((r) => r[c] != null && r[c] < v); return q; },
        gt: (c: string, v: any) => { data = data.filter((r) => r[c] != null && r[c] > v); return q; },
        in: (c: string, vs: any[]) => { data = data.filter((r) => vs.includes(r[c])); return q; },
        is: (c: string, v: any) => { data = data.filter((r) => (v === null ? r[c] == null : r[c] === v)); return q; },
        neq: () => q, not: () => q, or: () => q, order: () => q, limit: () => q,
        range: (a: number, b: number) => Promise.resolve({ data: data.slice(a, b + 1), error: null }),
        maybeSingle: () => Promise.resolve({ data: data[0] ?? null, error: null }),
        then: (res: any) => Promise.resolve({ data, error: null }).then(res),
      };
      return q;
    },
  };
}

const OCT = { from: "2026-10-01", to: "2026-10-31" };

describe("registro de métricas: as três bases", () => {
  it("competência: fatura conta no mês da fatura, antecipada no mês em que venceria", () => {
    // 250 + parcela antiga 120 − estorno 40 = 330 (compra de 28/10 e parcela antecipada vão para novembro)
    expect(sumMetric(ROWS, { metric: "expense", basis: "competence", ...OCT })).toBe(330);
    expect(metricDate(ROWS[1], "competence")).toBe("2026-11-01");
  });
  it("compra: tudo no dia do lançamento", () => {
    // 250 + 300 + 120 (antecipada, lançada em 05/10) − 40 = 630
    expect(sumMetric(ROWS, { metric: "expense", basis: "purchase", ...OCT })).toBe(630);
  });
  it("dia: parcela 2+ não é gasto de nenhum dia", () => {
    expect(sumMetric(ROWS, { metric: "expense", basis: "day", ...OCT })).toBe(510);
  });
  it("transferência, fatura, investimento e pendente nunca são gasto; receita é só a renda", () => {
    expect(periodFlows(ROWS, { basis: "competence", ...OCT })).toEqual({ income: 5000, expense: 330, net: 4670 });
  });
});

describe("paridade: Home, Nino e indicadores de dia = registro", () => {
  it("Home (totais do mês) = competência", () => {
    const m = computeMonthlyTotals(ROWS, "2026-10");
    expect(m.expense).toBe(sumMetric(ROWS, { metric: "expense", basis: "competence", ...OCT }));
    expect(m.income).toBe(sumMetric(ROWS, { metric: "income", basis: "competence", ...OCT }));
  });
  it("gasto por data e indicador de dia = bases purchase e day", () => {
    expect(computeBehavioralExpense(ROWS, { start: OCT.from, end: OCT.to })).toBe(sumMetric(ROWS, { metric: "expense", basis: "purchase", ...OCT }));
    expect(computeDayLevelExpense(ROWS, { start: OCT.from, end: OCT.to })).toBe(sumMetric(ROWS, { metric: "expense", basis: "day", ...OCT }));
  });
  it("Nino analyze_spending (competência e compra) = registro", async () => {
    for (const basis of ["competence", "purchase"] as const) for (const metric of ["expense", "income"] as const) {
      const r: any = await analyze_spending({ sb: fakeSb(ROWS), user_id: U } as any, { ...OCT, metric, view: "total", group_by: "category", date_basis: basis });
      expect(r.result?.total_metric, `${metric}/${basis}`).toBe(sumMetric(ROWS, { metric, basis, ...OCT }));
    }
  });
  it("Nino spending_aggregate = competência", async () => {
    const r: any = await spending_aggregate({ sb: fakeSb(ROWS), user_id: U } as any, { ...OCT, metric: "expense", group_by: ["category"] } as any);
    expect(r.result?.total).toBe(sumMetric(ROWS, { metric: "expense", basis: "competence", ...OCT }));
  });
  it("relatório Meu mês (ledger do relatório) = competência", () => {
    const ledger = toLedger(ROWS, new Map([["cat-merc", "Mercado"], ["cat-sal", "Salário"]]), [], OCT);
    const sum = (kind: string) => Math.round(ledger.filter((e) => e.kind === kind).reduce((a, e) => a + e.amount, 0) * 100) / 100;
    expect(sum("expense")).toBe(sumMetric(ROWS, { metric: "expense", basis: "competence", ...OCT }));
    expect(sum("income")).toBe(sumMetric(ROWS, { metric: "income", basis: "competence", ...OCT }));
  });
});
