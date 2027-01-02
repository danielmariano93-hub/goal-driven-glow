// Salário que cai antes do dia previsto (caso real de 21/12: o de 27/12 caiu em 18/12).
// 1. A previsão do mês não pode esperar outro salário em 27/12 (future_income.v2).
// 2. Entrada por Pix/TED com categoria de renda conta como renda (income_classification.v1).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { computeFutureIncomeProjection } from "@/lib/engine/incomeProjection";
import { NON_EARNED_INCOME_CATEGORY_SOURCE, isEarnedIncomeCategoryName } from "@/lib/engine/facts";

const settings = { approximate_monthly_income: 9430.44, income_frequency: "mensal", income_day: 27 };
const inc = (occurred_at: string, amount: number) => ({ status: "confirmed", type: "income", occurred_at, amount, movement_kind: "transaction" });
const proj = (txs: unknown[], today: Date, s: unknown = settings, periodEnd = "2026-12-31") =>
  computeFutureIncomeProjection({ settings: s as never, txs: txs as never, recurring: [], today, periodEnd });
const DEC21 = new Date(2026, 11, 21, 12);

describe("salário antecipado na previsão do mês", () => {
  it("salário de 27/12 pago em 18/12: não espera outro em 27/12", () => {
    expect(proj([inc("2026-11-27", 9309.87), inc("2026-12-18", 9353.88)], DEC21).events).toEqual([]);
  });
  it("sem o salário antecipado, a previsão continua esperando o de 27/12", () => {
    const r = proj([inc("2026-11-27", 9309.87)], DEC21);
    expect(r.events.map((e) => e.date)).toEqual(["2026-12-27"]);
    expect(r.total).toBe(9430.44);
  });
  it("outra entrada no mesmo dia, de valor diferente (13º), não toma o lugar do salário", () => {
    expect(proj([inc("2026-12-18", 6597.32)], DEC21).events.map((e) => e.date)).toEqual(["2026-12-27"]);
  });
  it("pagamento muito antes (mais de 20 dias) não é lido como o salário do mês", () => {
    expect(proj([inc("2026-12-03", 9400)], new Date(2026, 11, 4, 12)).events.map((e) => e.date)).toEqual(["2026-12-27"]);
  });
  it("um recebimento cobre uma entrada só: quinzenal 5 e 20, o pagamento do dia 5 não cobre o do dia 20", () => {
    const q = { approximate_monthly_income: 4000, income_frequency: "quinzenal", income_day: 5 };
    const r = proj([inc("2026-12-05", 2000)], new Date(2026, 11, 8, 12), q);
    expect(r.events.map((e) => e.date)).toEqual(["2026-12-20"]);
  });
  it("adiantamento da segunda quinzena (pago no dia 12 para o dia 20) cobre a do dia 20", () => {
    const q = { approximate_monthly_income: 4000, income_frequency: "quinzenal", income_day: 5 };
    const r = proj([inc("2026-12-05", 2000), inc("2026-12-12", 2000)], new Date(2026, 11, 13, 12), q);
    expect(r.events).toEqual([]);
  });
});

describe("Pix/TED com categoria de renda conta como renda", () => {
  const sql = readFileSync("supabase/migrations/20261221130000_income_categorized_transfer.sql", "utf8");
  const code = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  it("SQL e TypeScript usam a mesma lista de categorias fora da renda", () => {
    expect(sql).toContain(NON_EARNED_INCOME_CATEGORY_SOURCE.replace(/^\(/, "'(").replace(/\)$/, ")'"));
  });
  it("o gatilho promove entrada com categoria de renda e desfaz quando a categoria deixa de ser renda", () => {
    expect(code).toMatch(/elsif new\.type = 'income' then\s+v_from := 'external_transfer_in';\s+v_counts := new\.category_id is not null and public\.category_is_earned_income\(new\.category_id\);/);
    expect(code).toMatch(/new\.movement_kind := 'transaction';\s+new\.promoted_from_transfer := true;/);
    expect(code).toMatch(/new\.movement_kind := v_from;\s+new\.promoted_from_transfer := false;/);
    // gasto continua como era (pix_consumption.v2)
    expect(code).toMatch(/if new\.type = 'expense' then\s+v_from := 'external_transfer_out';\s+v_counts := new\.category_id is not null and public\.category_is_consumption\(new\.category_id\);/);
  });
  it("a migração não altera lançamentos de ninguém", () => {
    expect(code).not.toMatch(/^\s*update\s+public\.transactions/im);
  });
  it("categorias reais: salário, renda extra, férias/bônus, presente e aluguel contam; empréstimo, divisão, estorno, resgate e rendimento não", () => {
    for (const [name, slug] of [["Salário", "salario"], ["Renda Extra", "renda-extra"], ["Ferias & Bonus", "ferias-bonus-088920"], ["Presente Recebido", "presente"], ["Aluguel Mãe", "aluguel-mae-088920"]]) {
      expect(isEarnedIncomeCategoryName(name, slug), name).toBe(true);
    }
    for (const [name, slug] of [["Crédito de empréstimo", "credito-emprestimo"], ["Divisão Rolê", "divisao-role-088920"], ["Estornos", "estornos-088920"], ["Resgates de Aplicações", "resgates-de-aplicacoes-088920"], ["Rendimento de Investimentos", "investimentos-rendimento"], ["Antecipação Fatura", "antecipacao-fatura-088920"]]) {
      expect(isEarnedIncomeCategoryName(name, slug), name).toBe(false);
    }
  });
});

describe("bateria sintética: persona com salário antecipado", async () => {
  const { contextFor, refDate } = await import("../../supabase/functions/_shared/synthetic/plan.mjs");
  for (const day of ["2026-12-21", "2026-12-01", "2026-11-30", "2027-01-24", "2027-02-26", "2026-12-04", "2027-01-02", "2027-03-03"]) {
    it(`a previsão não espera o salário que já caiu (hoje ${day})`, () => {
      const c = contextFor("salario_antecipado", refDate(day))!;
      const spec = c.spec as any;
      const txs = spec.transactions.map((t: any) => ({ status: t.status, type: t.type, occurred_at: t.date, amount: t.amount, movement_kind: t.movement_kind ?? "transaction" }));
      const [y, m] = day.split("-").map(Number);
      const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
      const r = computeFutureIncomeProjection({ settings: spec.income_settings, txs, recurring: [], today: new Date(y, m - 1, Number(day.slice(8)), 12), periodEnd: end });
      expect(r.events).toEqual([]);
      const early = spec.transactions.find((t: any) => t.movement_kind === "external_transfer_in");
      expect(early.category).toBe("Salário");
      // O salário antecipado cai sempre no mês corrente, então as perguntas do salário valem em qualquer dia.
      expect(early.date.slice(0, 7)).toBe(day.slice(0, 7));
      expect(early.date <= day).toBe(true);
      expect(c.truth["sal:early"]).toBe(6200);
    });
  }
});
