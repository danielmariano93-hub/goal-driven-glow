import { describe, expect, it } from "vitest";
import { monthsNamedIn, resolveTimeSpec, resolveTimeSpecAt, unconsumedFields, windowContradictsText, type TimeSpec } from "../../supabase/functions/_shared/time/TimeSpec";
import { resolvePeriodExpressionV3 } from "../../supabase/functions/_shared/agent/v3/TemporalContractV3";

const spec = (kind: TimeSpec["kind"], p: Partial<TimeSpec> = {}): TimeSpec => ({ kind, offset: null, extent: null, month: null, year: null, days: null, from_day: null, to_day: null, from: null, to: null, ...p });
const w = (s: TimeSpec, today: string) => { const r = resolveTimeSpec(s, today); return r ? `${r.from}..${r.to}` : null; };

describe("F2: day_range/since_day honram o mês nomeado (caso P06)", () => {
  const T = "2026-11-30";
  it("do dia 1 ao 15 de outubro → outubro, não novembro", () => {
    expect(w(spec("day_range", { from_day: 1, to_day: 15, month: 10 }), T)).toBe("2026-10-01..2026-10-15");
  });
  it("mês nomeado à frente do atual é o do ano anterior; com ano explícito respeita o ano", () => {
    expect(w(spec("day_range", { from_day: 1, to_day: 15, month: 12 }), T)).toBe("2025-12-01..2025-12-15");
    expect(w(spec("day_range", { from_day: 1, to_day: 15, month: 10, year: 2025 }), T)).toBe("2025-10-01..2025-10-15");
    expect(w(spec("day_range", { from_day: 1, to_day: 15, month: 1, year: 2027 }), T)).toBeNull();
  });
  it("mês nomeado e offset discordantes não resolvem; concordantes resolvem", () => {
    expect(w(spec("day_range", { from_day: 1, to_day: 15, month: 10, offset: -2 }), T)).toBeNull();
    expect(w(spec("day_range", { from_day: 1, to_day: 15, month: 10, offset: -1 }), T)).toBe("2026-10-01..2026-10-15");
  });
  it("sem mês nomeado segue o offset", () => {
    expect(w(spec("day_range", { from_day: 1, to_day: 15 }), T)).toBe("2026-11-01..2026-11-15");
    expect(w(spec("day_range", { from_day: 1, to_day: 15, offset: -1 }), T)).toBe("2026-10-01..2026-10-15");
  });
  it("fim de mês curto: 1 a 31 de fevereiro vira 1 a 28/29", () => {
    expect(w(spec("day_range", { from_day: 1, to_day: 31, month: 2 }), T)).toBe("2026-02-01..2026-02-28");
    expect(w(spec("day_range", { from_day: 20, to_day: 31, month: 2, year: 2024 }), T)).toBe("2024-02-20..2024-02-29");
    expect(w(spec("day_range", { from_day: 30, to_day: 31, month: 2 }), T)).toBeNull();
  });
  it("desde o dia 20 de outubro vai até hoje", () => {
    expect(w(spec("since_day", { from_day: 20, month: 10 }), T)).toBe("2026-10-20..2026-11-30");
    expect(w(spec("since_day", { from_day: 5 }), T)).toBe("2026-11-05..2026-11-30");
    expect(w(spec("since_day", { from_day: 31, month: 11 }), T)).toBeNull();
  });
});

describe("F2: campo preenchido e ignorado invalida o spec", () => {
  const T = "2026-11-30";
  it("lista os campos que o tipo não lê", () => {
    expect(unconsumedFields(spec("calendar_month", { offset: -1, month: 10 }))).toEqual(["month"]);
    expect(unconsumedFields(spec("week", { offset: -1, days: 7 }))).toEqual(["days"]);
    expect(unconsumedFields(spec("named_month", { month: 10, offset: 0, extent: "whole" }))).toEqual([]);
  });
  it("não resolve janela quando há intenção descartada", () => {
    expect(w(spec("calendar_month", { offset: 0, month: 10 }), T)).toBeNull();
    expect(w(spec("rolling_days", { days: 7, from_day: 3 }), T)).toBeNull();
    expect(w(spec("named_month", { month: 10, offset: -3 }), T)).toBeNull();
    expect(w(spec("today", { from: "2026-10-01" }), T)).toBeNull();
  });
});

describe("F2: a janela não pode contradizer o mês que a pessoa nomeou", () => {
  it("detecta meses no texto, com ou sem acento", () => {
    expect(monthsNamedIn("do dia 1 ao 15 de Outubro")).toEqual([10]);
    expect(monthsNamedIn("marco e abril")).toEqual([3, 4]);
    expect(monthsNamedIn("mês passado")).toEqual([]);
  });
  it("contradição: outubro citado, janela em novembro", () => {
    expect(windowContradictsText({ from: "2026-11-01", to: "2026-11-15" }, "do dia 1 ao 15 de outubro")).toBe(true);
    expect(windowContradictsText({ from: "2026-10-01", to: "2026-10-15" }, "do dia 1 ao 15 de outubro")).toBe(false);
    expect(windowContradictsText({ from: "2026-09-20", to: "2026-11-30" }, "desde 20 de setembro")).toBe(false);
  });
  it("spec do modelo que esquece o mês é descartado e a gramática literal acerta", () => {
    const now = new Date("2026-11-30T15:00:00Z");
    const value = "do dia 1 ao dia 15 de outubro";
    const wrong = spec("day_range", { from_day: 1, to_day: 15, offset: 0 });
    const r = resolvePeriodExpressionV3({ value, source: "current_turn", source_span: value, spec: wrong } as never, now);
    expect(r && `${r.from}..${r.to}`).toBe("2026-10-01..2026-10-15");
    expect(r?.resolved_by).toBe("legacy");
  });
});

describe("F2: matriz de datas difíceis, independente do fuso do servidor", () => {
  // O dia civil vem de São Paulo; o resultado não pode depender de TZ do processo.
  const cases: Array<[string, TimeSpec, string]> = [
    ["2026-11-30T23:30:00-03:00", spec("calendar_month", { offset: 0 }), "2026-11-01..2026-11-30"],
    ["2026-12-01T00:30:00-03:00", spec("calendar_month", { offset: -1 }), "2026-11-01..2026-11-30"],
    ["2027-01-01T01:00:00-03:00", spec("year", { offset: -1 }), "2026-01-01..2026-12-31"],
    ["2027-01-01T01:00:00-03:00", spec("named_month", { month: 12 }), "2026-12-01..2026-12-31"],
    ["2028-02-29T22:00:00-03:00", spec("calendar_month", { offset: 0 }), "2028-02-01..2028-02-29"],
    ["2028-03-31T12:00:00-03:00", spec("same_days_previous_month"), "2028-02-01..2028-02-29"],
    ["2026-11-30T00:10:00-03:00", spec("week", { offset: 0 }), "2026-11-30..2026-11-30"],
    ["2026-11-29T23:50:00-03:00", spec("week", { offset: 0 }), "2026-11-23..2026-11-29"],
    ["2026-11-30T12:00:00-03:00", spec("week", { offset: -1 }), "2026-11-23..2026-11-29"],
  ];
  for (const [instant, s, expected] of cases) {
    it(`${instant} ${s.kind}`, () => {
      const r = resolveTimeSpecAt(s, new Date(instant));
      expect(r && `${r.from}..${r.to}`).toBe(expected);
    });
  }
});
