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

describe("Contas fixas × dia a dia", () => {
  const months = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"];
  const rent = [3800, 3700, 8200, 3845.71, 3318.5, 3808.02];
  const entries: V2Entry[] = [
    ...months.flatMap((m, i) => [
      e(`r${i}`, `${m}-30`, rent[i], "Moradia"),
      e(`l${i}`, `${m}-05`, 200, "Energia"),
      e(`s${i}`, `${m}-13`, 12.94, "Seguros"),
      e(`d${i}`, `${m}-29`, 800, "Dízimo"),
      e(`f${i}`, `${m}-10`, i < 4 ? 2000 : 1000, "Alimentação"),
    ]),
    e("vest", "2026-08-10", 100, "Vestuário"), e("vest2", "2026-09-10", 100, "Vestuário"), e("vest3", "2026-10-10", 100, "Vestuário"), e("vest4", "2026-11-10", 100, "Vestuário"),
    e("nl", "2026-11-05", 220, "Energia"), e("ns", "2026-11-13", 12.94, "Seguros"),
    e("nf", "2026-11-12", 400, "Alimentação"), e("nd", "2026-11-28", 900, "Dízimo"),
  ];
  const rows = classifyLedger(entries, {}, () => false, "2026-11").rows;
  const run = (confirmations: Array<{ categoryId: string; month: string; amount: number }> = []) =>
    buildPurchases({ rows, lookahead: [], month: "2026-11", windowDays: 29, refMonths: months, windowOf: () => 29, compare: "previous", fixedBills: { confirmations, dailyHabitualFrom: "2026-09" } })!;

  it("moradia é sempre fixa, com a média dos 3 últimos meses enquanto não for lançada", () => {
    const rentBill = run().fixed!.items.find((i) => i.name === "Moradia")!;
    expect(rentBill).toMatchObject({ status: "pending", basis: "average3", expected: 3657.41, typicalDay: 30 });
  });
  it("conta de nome fixo presente em 4 dos 6 meses entra; dízimo e vestuário ficam no dia a dia", () => {
    const f = run().fixed!;
    expect(f.items.map((i) => i.name).sort()).toEqual(["Energia", "Moradia", "Seguros"]);
    expect(f).toMatchObject({ paidCount: 2, pendingCount: 1, paid: 232.94 });
  });
  it("o valor confirmado vale enquanto não há lançamento; o lançamento real sempre prevalece", () => {
    expect(run([{ categoryId: "Moradia", month: "2026-11", amount: 3900 }]).fixed!.items.find((i) => i.name === "Moradia")).toMatchObject({ basis: "confirmed", expected: 3900 });
    expect(run([{ categoryId: "Energia", month: "2026-11", amount: 999 }]).fixed!.items.find((i) => i.name === "Energia")).toMatchObject({ basis: "paid", expected: 220 });
  });
  it("dia a dia exclui as contas fixas e o normal usa só meses com o Ticket", () => {
    const d = run().daily;
    expect(d.bought).toBe(1400); // alimentação 400 + vestuário 100 + dízimo 900
    expect(d.refMonths).toEqual(["2026-09", "2026-10"]);
    expect(d.curve[28].habitual).toBe(1900); // set e out: 1000 + 100 + 800
  });
  it("o usuário pode tirar uma conta (até moradia) ou incluir outra categoria", () => {
    const p = buildPurchases({ rows, lookahead: [], month: "2026-11", windowDays: 29, refMonths: months, windowOf: () => 29, compare: "previous",
      fixedBills: { confirmations: [], dailyHabitualFrom: "2026-09", exclude: ["Energia", "Moradia"], include: ["Dízimo"] } })!;
    expect(p.fixed!.items.map((i) => i.name).sort()).toEqual(["Dízimo", "Seguros"]);
    expect(p.fixed!.items.find((i) => i.name === "Dízimo")).toMatchObject({ status: "paid", paid: 900 });
    expect(p.daily.bought).toBe(720); // alimentação 400 + vestuário 100 + luz 220
  });
  it("uma compra pequena em moradia não marca o aluguel como pago", () => {
    const small = classifyLedger([...entries, e("pastel", "2026-11-08", 13.9, "Moradia")], {}, () => false, "2026-11").rows;
    const p = buildPurchases({ rows: small, lookahead: [], month: "2026-11", windowDays: 29, refMonths: months, windowOf: () => 29, compare: "previous", fixedBills: { confirmations: [], dailyHabitualFrom: "2026-09" } })!;
    expect(p.fixed!.items.find((i) => i.name === "Moradia")).toMatchObject({ status: "pending", expected: 3657.41, paid: 13.9 });
  });
});

