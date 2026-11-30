import { describe, expect, it } from "vitest";
import { SCENARIOS } from "../../supabase/functions/_shared/synthetic/scenarios.mjs";
import { contextFor, refDate } from "../../supabase/functions/_shared/synthetic/plan.mjs";
import { PERSONAS } from "../../supabase/functions/_shared/synthetic/personas.mjs";
import { executedWindows, expectedWindow, gradeExecutedWindow } from "../../supabase/functions/_shared/synthetic/periodTruth.mjs";
import { scoreScenario } from "../../supabase/functions/_shared/synthetic/score.mjs";
import { resolvePeriodExpressionV3 } from "../../supabase/functions/_shared/agent/v3/TemporalContractV3";
import { resolveTimeSpec, type TimeSpec } from "../../supabase/functions/_shared/time/TimeSpec";
import { deploysDuring } from "../../supabase/functions/_shared/synthetic/worker";

// Portão offline da avaliação (Fase 2): roda em todo PR, sem IA e sem banco. Confere a parte determinística do
// caminho de cada pergunta de período da suíte sintética contra um gabarito calculado de forma independente.

const HARD_DAYS = ["2026-11-30", "2026-12-01", "2027-01-01", "2027-01-15", "2028-02-29", "2028-03-31", "2026-11-23"];
const spec = (kind: TimeSpec["kind"], p: Partial<TimeSpec> = {}): TimeSpec => ({ kind, offset: null, extent: null, month: null, year: null, days: null, from_day: null, to_day: null, from: null, to: null, ...p });
const windowed = () => SCENARIOS.filter((sc: any) => {
  const c = contextFor(PERSONAS[0].id, refDate("2026-11-30"));
  return !!(sc.expect(c.ctx) as any).window || ["P06", "P08", "P09"].includes(sc.id);
});

/** O spec que a instrução 35h2 manda o interpretador produzir para cada forma de janela. */
function canonicalSpec(window: string, today: string): TimeSpec {
  const [y, m] = today.split("-").map(Number);
  const back = (n: number) => { const idx = y * 12 + (m - 1) - n; return { year: Math.floor(idx / 12), month: (idx % 12) + 1 }; };
  if (window === "MTD") return spec("calendar_month", { offset: 0, extent: "to_date" });
  const d15 = /^D15:M(\d)$/.exec(window);
  if (d15) return spec("day_range", { from_day: 1, to_day: 15, ...back(Number(d15[1])) });
  const n = Number(window.slice(1));
  return spec("named_month", { ...back(n), extent: "whole" });
}

describe("portão offline: janelas das perguntas de período", () => {
  it("a suíte tem perguntas de período com gabarito de janela", () => {
    expect(windowed().length).toBeGreaterThanOrEqual(10);
  });
  for (const day of HARD_DAYS) {
    it(`gramática literal = gabarito independente (hoje ${day})`, () => {
      const ref = refDate(day);
      const misses: string[] = [];
      for (const persona of PERSONAS) {
        const c = contextFor(persona.id, ref);
        for (const sc of SCENARIOS as any[]) {
          const e = sc.expect(c.ctx);
          if (!e.window) continue;
          const text = sc.turns(c.ctx)[0];
          const r = resolvePeriodExpressionV3({ value: text, source: "current_turn", source_span: text } as never, new Date(`${day}T15:00:00Z`));
          const w = expectedWindow(day, e.window);
          if (!r || r.from !== w.from || r.to !== w.to) misses.push(`${persona.id}/${sc.id} "${text}" → ${r?.from}..${r?.to} (esperado ${w.from}..${w.to})`);
        }
      }
      expect(misses).toEqual([]);
    });
    it(`spec canônico do interpretador = gabarito independente (hoje ${day})`, () => {
      for (const window of ["MTD", "M1", "M2", "M3", "D15:M1"]) {
        const r = resolveTimeSpec(canonicalSpec(window, day), day);
        const w = expectedWindow(day, window);
        expect(r && `${r.from}..${r.to}`, window).toBe(`${w.from}..${w.to}`);
      }
    });
  }
  it("relação metamórfica: 'mês passado' ≡ o mês pelo nome; datas literais ≡ 'do dia 1 ao 15 de <mês>'", () => {
    for (const day of HARD_DAYS) {
      const named = resolveTimeSpec(canonicalSpec("M1", day), day);
      const relative = resolveTimeSpec(spec("calendar_month", { offset: -1 }), day);
      expect(relative && `${relative.from}..${relative.to}`).toBe(named && `${named.from}..${named.to}`);
      const d15 = resolveTimeSpec(canonicalSpec("D15:M1", day), day)!;
      const explicit = resolveTimeSpec(spec("explicit_range", { from: d15.from, to: d15.to }), day);
      expect(explicit && `${explicit.from}..${explicit.to}`).toBe(`${d15.from}..${d15.to}`);
    }
  });
  it("relação metamórfica: deslocar o 'hoje' desloca a janela junto", () => {
    expect(expectedWindow("2026-11-30", "M1")).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(expectedWindow("2026-12-01", "M1")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(expectedWindow("2027-01-01", "D15:M1")).toEqual({ from: "2026-12-01", to: "2026-12-15" });
    expect(expectedWindow("2028-03-31", "M1")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
  });
});

describe("asserção de trajetória: a janela executada decide", () => {
  const call = (args: unknown) => ({ tool_name: "analyze_spending", ok: true, args });
  it("extrai janelas em qualquer nível dos argumentos", () => {
    expect(executedWindows([call({ from: "2026-10-01", to: "2026-10-15" }), call({ period_a: { from: "2026-09-01", to: "2026-09-30" } }), { tool_name: "x", ok: false, args: { from: "2026-01-01", to: "2026-01-02" } }]))
      .toEqual([{ from: "2026-10-01", to: "2026-10-15" }, { from: "2026-09-01", to: "2026-09-30" }]);
  });
  it("P06: calcular novembro quando pediu outubro reprova; outubro aprova; janela parecida só registra", () => {
    const today = "2026-11-30";
    expect(gradeExecutedWindow({ tool_calls: [call({ from: "2026-11-01", to: "2026-11-15" })], today, spec: "D15:M1" }).verdict).toBe("WRONG");
    expect(gradeExecutedWindow({ tool_calls: [call({ from: "2026-10-01", to: "2026-10-15" })], today, spec: "D15:M1" }).verdict).toBe("CORRECT");
    expect(gradeExecutedWindow({ tool_calls: [call({ from: "2026-10-01", to: "2026-10-31" })], today, spec: "D15:M1" }).verdict).toBe("UNVERIFIED");
    expect(gradeExecutedWindow({ tool_calls: [], today, spec: "D15:M1" }).verdict).toBe("UNVERIFIED");
  });
  it("o veredito do cenário cai para WRONG mesmo com o número certo no texto", () => {
    const res = scoreScenario({
      expect: { numbers: ["d15:exp:M1"], window: "D15:M1" }, replies: ["Você gastou R$ 337,50 de 1 a 15 de outubro."],
      state: { txs: [] }, truth: { "d15:exp:M1": 337.5 }, level: 2, today: "2026-11-30",
      tool_calls: [call({ from: "2026-11-01", to: "2026-11-15" })],
    } as never) as any;
    expect(res.verdict).toBe("WRONG");
    expect(res.layers.periodo).toBe("WRONG");
  });
});

describe("versão fixa da rodada", () => {
  it("detecta publicação que cruzou a rodada", () => {
    const windows = [
      { kind: "deploy", started_at: "2026-11-30T14:11:00Z", ended_at: "2026-11-30T14:13:00Z", note: "9c21fb4" },
      { kind: "deploy", started_at: "2026-11-30T10:00:00Z", ended_at: "2026-11-30T10:02:00Z", note: "antigo" },
      { kind: "outage", started_at: "2026-11-30T14:20:00Z", ended_at: null, note: "queda" },
    ];
    expect(deploysDuring(windows, "2026-11-30T14:00:00Z", "2026-11-30T14:30:00Z")).toEqual(["9c21fb4"]);
    expect(deploysDuring(windows, "2026-11-30T15:00:00Z", "2026-11-30T15:30:00Z")).toEqual([]);
  });
});
