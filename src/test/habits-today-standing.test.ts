// Conta única de "em dia hoje": a mesma função alimenta o anel da Home e a resposta do Nino, para não divergirem
// (antes a Home contava diários + semanais = 1/6 e o WhatsApp só diários = 1/4).
import { describe, expect, it } from "vitest";
import { todayStanding, countsDone, type StandingView } from "@/lib/habits/engine/standing";

const TODAY = "2026-12-10";
const WEEK_START = "2026-12-07"; // segunda
const daily = (outcome: string, form = "check", title = "d"): StandingView => ({
  form, habit: { started_on: "2026-01-01", kind: "do_daily", title }, summary: { model: "daily", today: { outcome }, week: null, streak: 0 },
});
const weekly = (count: number, target: number, title = "w"): StandingView => ({
  form: "weekly", habit: { started_on: "2026-01-01", kind: "do_weekly_count", title },
  summary: { model: "weekly", today: { outcome: "unlogged" }, week: { week_start: WEEK_START, target, count }, streak: 0 },
});

describe("todayStanding", () => {
  it("conta diários previstos + cada semanal como item; feito = diário resolvido + semanal no ritmo", () => {
    const views = [
      daily("done", "check", "Vitamina"),     // feito
      daily("unlogged", "check", "Água"),       // pendente
      daily("unlogged", "check", "Ler A"),      // pendente
      daily("unlogged", "check", "Ler B"),      // pendente
      weekly(3, 4, "Treinar"),                   // 3 de 4 numa quarta: no ritmo → feito
    ];
    const st = todayStanding(views, TODAY);
    expect(st.total).toBe(5);        // 4 diários + 1 semanal
    expect(st.done).toBe(2);         // 1 diário feito + treinar no ritmo
    expect(st.remaining).toBe(3);
    expect(st.pending.map((v) => v.habit.title)).toEqual(["Água", "Ler A", "Ler B"]);
  });
  it("teto (ceiling), folga (rest) e 'não previsto' não entram na conta do dia", () => {
    const views = [
      daily("unlogged", "ceiling", "Café (limite)"),  // teto: fora
      daily("rest", "check", "Folga"),                  // folga: fora
      daily("not_expected", "check", "Hoje não é dia"), // não previsto: fora
      daily("done", "check", "Feito"),                  // conta
    ];
    const st = todayStanding(views, TODAY);
    expect(st.total).toBe(1);
    expect(st.done).toBe(1);
    expect(st.remaining).toBe(0);
  });
  it("semanal já batido conta como feito", () => {
    expect(todayStanding([weekly(4, 4, "Treinar")], TODAY)).toMatchObject({ total: 1, done: 1 });
    expect(countsDone(daily("minimum", "check"))).toBe(true);
    expect(countsDone(daily("minimum", "amount"))).toBe(false);
  });
});
