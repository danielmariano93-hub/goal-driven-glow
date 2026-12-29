// Rodada de 29/12 (Q17): "quanto gastei com mercado em novembro? tô gastando mais que ganho todo mês" respondeu
// "R$ 1.131,74 foi o gasto típico com mercado em novembro" — a mediana de 6 meses apresentada como se fosse novembro.
// Causa: o resolver de aspecto via o "todo mês" da frase solta e decidia "hábito" antes de olhar o mês nomeado.
import { describe, expect, it } from "vitest";
import { resolveTimeAspectPt } from "../../supabase/functions/_shared/analytics/periodResolver";

const now = new Date("2026-12-29T12:00:00Z");
const aspect = (t: string) => resolveTimeAspectPt(t, now);

describe("mês nomeado com verbo no passado é o total daquele mês", () => {
  it.each([
    "quanto gastei com mercado em novembro? tô gastando mais que ganho todo mês",
    "quanto gastei em novembro? eu gasto demais todo mês",
    "quanto recebi em outubro? meu salário cai todo mês no dia 5",
  ])("%s → calendário do mês", (t) => {
    const a = aspect(t);
    expect(a.aspect).toBe("calendar");
    expect(a.reduce).toBe("sum");
    expect(a.from.slice(0, 7)).toBe(a.to.slice(0, 7));
  });

  it("novembro é o mês pedido, não a janela de 6 meses", () => {
    const a = aspect("quanto gastei com mercado em novembro? tô gastando mais que ganho todo mês");
    expect([a.from, a.to]).toEqual(["2026-11-01", "2026-11-30"]);
  });
});

describe("o hábito continua onde a pergunta é de hábito", () => {
  it.each([
    "quanto gasto por mês com mercado?",
    "quanto eu costumo gastar com mercado?",
    "quanto gasto normalmente com delivery todo mês?",
  ])("%s → hábito", (t) => {
    expect(aspect(t).aspect).toBe("habitual");
  });
  it("janela de vários meses com 'por mês' segue série mês a mês", () => {
    expect(aspect("quanto eu gastei por mês nos últimos 3 meses?").aspect).toBe("trend");
  });
});
