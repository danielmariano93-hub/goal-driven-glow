import { describe, expect, it } from "vitest";
import { buildPurchases, classifyLedger, type V2Entry } from "@/lib/engine/reportV2";

const e = (id: string, date: string, amount: number, category: string, extra: Partial<V2Entry> = {}): V2Entry =>
  ({ id, date, kind: "expense", amount, category_id: category, category, merchant_key: null, merchant: null, ...extra });
const cls = (xs: V2Entry[]) => classifyLedger(xs, {}, () => false, "2026-11").rows;

describe("Compras do mês × vindo de meses anteriores", () => {
  const entries = [
    e("a", "2026-11-03", 100, "Transporte"),                                            // compra de novembro (conta)
    e("b", "2026-11-01", 60, "Transporte", { chart_date: "2026-10-28" }),             // compra de outubro na fatura de novembro
    e("c", "2026-11-01", 40, "Transporte", { chart_carried: true }),                  // parcela antiga
    e("d", "2026-11-10", 30, "Lazer"),
    e("p1", "2026-10-05", 80, "Transporte"), e("p2", "2026-10-09", 20, "Lazer"),      // outubro (base de comparação)
    e("h1", "2026-09-05", 50, "Transporte"),
  ];
  const look = [e("n", "2026-12-01", 25, "Lazer", { chart_date: "2026-11-26" })];       // cartão depois do fechamento
  const p = buildPurchases({ rows: cls(entries), lookahead: cls(look), month: "2026-11", windowDays: 29, refMonths: ["2026-09", "2026-10"], windowOf: () => 29, compare: "previous" })!;
  it("separa compras do mês, parcelas antigas e compras do mês anterior", () => {
    expect(p).toMatchObject({ bought: 155, carried: 100, carriedOldInstallments: 40, carriedPreviousMonth: 60, boughtNextInvoice: 25 });
  });
  it("categorias na base de compras, com comparação às compras do mês anterior", () => {
    expect(p.categories.map((c) => [c.name, c.total, c.previous])).toEqual([["Transporte", 100, 140], ["Lazer", 55, 20]]);
    expect(p.carriedCategories).toEqual([expect.objectContaining({ name: "Transporte", total: 100, oldInstallments: 40, previousMonthPurchases: 60, count: 2 })]);
  });
  it("curva começa só com o que foi comprado no dia 1 e o habitual usa a mesma base", () => {
    expect(p.curve[0].current).toBe(0);
    expect(p.curve[2].current).toBe(100);
    expect(p.curve[28].current).toBe(155);
    expect(p.curve[28].habitual).toBe(105); // mediana de set (50) e out (160: inclui a compra de 28/10 que caiu na fatura de nov)
  });
  it("sem nada no mês, não há visão de compras", () => {
    expect(buildPurchases({ rows: [], lookahead: [], month: "2026-11", windowDays: 29, refMonths: [], windowOf: () => 29, compare: "previous" })).toBeNull();
  });
});
