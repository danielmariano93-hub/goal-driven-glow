import { describe, expect, it } from "vitest";
import { resolvePeriodExpressionV3 } from "../../supabase/functions/_shared/agent/v3/TemporalContractV3";

// Rodada de 01/01 às 03h: "de outubro a dezembro qnto gastei por mês em média" deu média de R$ 350,75
// porque o modelo marcou "dezembro" como "até hoje" e o código cortou o mês em 01/12 (dezembro "sem gastos").
const newYear = new Date("2027-01-01T06:04:00Z");
const midMonth = new Date("2026-11-18T15:00:00Z");
const base = { offset: null, extent: null, month: null, year: null, days: null, from_day: null, to_day: null, from: null, to: null };
const at = (value: string, span: string | null, spec: unknown, now: Date) =>
  resolvePeriodExpressionV3({ value, source: "current_turn", source_span: span, spec } as never, now);

describe("mês que já fechou é inteiro", () => {
  it("dezembro perguntado em 01/01 com recorte 'até hoje' do modelo vira o mês inteiro", () => {
    const r = at("dezembro", "dezembro", { ...base, kind: "named_month", month: 12, extent: "to_date" }, newYear);
    expect([r?.from, r?.to]).toEqual(["2026-12-01", "2026-12-31"]);
  });

  it("mês passado com recorte que a pessoa não pediu também é inteiro", () => {
    const r = at("mês passado", "mês passado", { ...base, kind: "calendar_month", offset: -1, extent: "to_date" }, midMonth);
    expect([r?.from, r?.to]).toEqual(["2026-10-01", "2026-10-31"]);
  });

  it("o recorte continua valendo quando a pessoa pede ('outubro até hoje', 'mesmo período')", () => {
    const a = at("outubro", "outubro até hoje", { ...base, kind: "named_month", month: 10, extent: "to_date" }, midMonth);
    expect([a?.from, a?.to]).toEqual(["2026-10-01", "2026-10-18"]);
    const b = at("mês passado", "mesmo período do mês passado", { ...base, kind: "calendar_month", offset: -1, extent: "to_date" }, midMonth);
    expect([b?.from, b?.to]).toEqual(["2026-10-01", "2026-10-18"]);
  });

  it("o mês corrente segue até hoje", () => {
    const r = at("novembro", "novembro", { ...base, kind: "named_month", month: 11, extent: "to_date" }, midMonth);
    expect([r?.from, r?.to]).toEqual(["2026-11-01", "2026-11-18"]);
  });

  it("o modelo não troca o mês que a pessoa disse: 'este mês' com o trecho 'dezembro' em 01/01 é dezembro", () => {
    const r = at("este mês", "dezembro", { ...base, kind: "calendar_month", offset: 0 }, newYear);
    expect([r?.from, r?.to]).toEqual(["2026-12-01", "2026-12-31"]);
  });

  it("sem trecho da pessoa, 'este mês' continua o mês corrente", () => {
    const r = at("este mês", null, { ...base, kind: "calendar_month", offset: 0 }, newYear);
    expect([r?.from, r?.to]).toEqual(["2027-01-01", "2027-01-01"]);
  });
});
