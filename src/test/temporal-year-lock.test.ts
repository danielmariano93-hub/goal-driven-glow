import { describe, expect, it } from "vitest";
import { specYearUnsupportedByText, windowYearUnsupportedByText, yearsWrittenIn, type TimeSpec } from "../../supabase/functions/_shared/time/TimeSpec";
import { resolvePeriodExpressionV3 } from "../../supabase/functions/_shared/agent/v3/TemporalContractV3";

// Bateria semanal de 15/12/2026 (P09): "quanto gastei de 01/11 a 15/11?" com o provedor degradado virou
// 01/11/2024 a 15/11/2024 e o Nino respondeu "0 de gastos". A pessoa não disse ano nenhum.
const NOW = new Date("2026-12-15T10:00:00-03:00");
const TODAY = "2026-12-15";
const spec = (kind: TimeSpec["kind"], p: Partial<TimeSpec> = {}): TimeSpec => ({ kind, offset: null, extent: null, month: null, year: null, days: null, from_day: null, to_day: null, from: null, to: null, ...p });
const expr = (value: string, s: TimeSpec | null, span: string | null = value) => ({ value, source: "current_turn" as const, source_span: span, spec: s });

describe("trava de ano: o modelo não escolhe um ano que a pessoa não disse", () => {
  it("P09: datas literais sem ano devolvidas pelo modelo em 2024 caem na leitura do texto (2026)", () => {
    const g = resolvePeriodExpressionV3(expr("de 01/11 a 15/11", spec("explicit_range", { from: "2024-11-01", to: "2024-11-15" })), NOW)!;
    expect(`${g.from}..${g.to}`).toBe("2026-11-01..2026-11-15");
    expect(g.resolved_by).toBe("legacy");
  });

  it("valor já normalizado em ISO com ano errado também é corrigido pelo trecho literal", () => {
    const g = resolvePeriodExpressionV3(expr("2024-11-01..2024-11-15", null, "de 01/11 a 15/11"), NOW)!;
    expect(`${g.from}..${g.to}`).toBe("2026-11-01..2026-11-15");
  });

  it("mês nomeado com ano inventado pelo modelo cai no ano certo", () => {
    const g = resolvePeriodExpressionV3(expr("em outubro", spec("named_month", { month: 10, year: 2024, extent: "whole" })), NOW)!;
    expect(`${g.from}..${g.to}`).toBe("2026-10-01..2026-10-31");
  });

  it("ano dito pela pessoa continua valendo", () => {
    const g = resolvePeriodExpressionV3(expr("de 01/11/2024 a 15/11/2024", spec("explicit_range", { from: "2024-11-01", to: "2024-11-15" })), NOW)!;
    expect(`${g.from}..${g.to}`).toBe("2024-11-01..2024-11-15");
    expect(g.resolved_by).toBe("time_spec");
    const yy = resolvePeriodExpressionV3(expr("de 01/11/24 a 15/11/24", spec("explicit_range", { from: "2024-11-01", to: "2024-11-15" })), NOW)!;
    expect(yy.resolved_by).toBe("time_spec");
  });

  it("'ano passado' deixa o modelo usar o ano anterior", () => {
    const g = resolvePeriodExpressionV3(expr("outubro do ano passado", spec("named_month", { month: 10, year: 2025, extent: "whole" })), NOW)!;
    expect(`${g.from}..${g.to}`).toBe("2025-10-01..2025-10-31");
    expect(g.resolved_by).toBe("time_spec");
  });

  it("virada de ano sem ano dito: dezembro passado e janeiro atual são aceitos", () => {
    expect(windowYearUnsupportedByText({ from: "2025-12-20", to: "2026-01-05" }, "de 20/12 a 05/01", "2026-01-10")).toBe(false);
    expect(windowYearUnsupportedByText({ from: "2024-12-20", to: "2025-01-05" }, "de 20/12 a 05/01", "2026-01-10")).toBe(true);
  });

  it("tipos calculados pelo código (sem ano do modelo) nunca são barrados", () => {
    expect(specYearUnsupportedByText(spec("year", { offset: -1 }), "ano passado", TODAY)).toBe(false);
    expect(specYearUnsupportedByText(spec("calendar_month", { offset: -1 }), "mês passado", TODAY)).toBe(false);
    expect(specYearUnsupportedByText(spec("rolling_days", { days: 400 }), "últimos 400 dias", TODAY)).toBe(false);
  });

  it("lê anos escritos em formatos comuns", () => {
    expect(yearsWrittenIn("de 01/11/24 a 15/11/2025, e em 2023").sort()).toEqual([2023, 2024, 2025]);
    expect(yearsWrittenIn("de 01/11 a 15/11")).toEqual([]);
  });
});
