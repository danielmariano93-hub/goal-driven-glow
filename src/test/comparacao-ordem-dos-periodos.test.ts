import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chronologicalComparisonPair } from "../../supabase/functions/_shared/analytics/multiPeriodResolver";

const dez = { from: "2026-12-01", to: "2026-12-18", label: "este mês" };
const nov = { from: "2026-11-01", to: "2026-11-18", label: "mês anterior" };

describe("comparação de dois períodos: o mais antigo é a base", () => {
  it("desfaz os papéis trocados pelo interpretador ('tô gastando mais ou menos que antes')", () => {
    expect(chronologicalComparisonPair([dez, nov])).toEqual([nov, dez]);
  });
  it("vale também para semanas ('últimos 7 dias ou os 7 dias anteriores')", () => {
    const ultimos = { from: "2026-12-11", to: "2026-12-17" };
    const anteriores = { from: "2026-12-04", to: "2026-12-10" };
    expect(chronologicalComparisonPair([ultimos, anteriores])).toEqual([anteriores, ultimos]);
  });
  it("mantém a ordem já certa, períodos que se sobrepõem e listas com mais de dois", () => {
    expect(chronologicalComparisonPair([nov, dez])).toEqual([nov, dez]);
    const overlap = [{ from: "2026-12-01", to: "2026-12-18" }, { from: "2026-11-15", to: "2026-12-05" }];
    expect(chronologicalComparisonPair(overlap)).toEqual(overlap);
    const tres = [dez, nov, { from: "2026-10-01", to: "2026-10-18" }];
    expect(chronologicalComparisonPair(tres)).toEqual(tres);
  });
  it("o núcleo usa essa ordem para a base e o alvo da comparação", () => {
    const src = readFileSync("supabase/functions/_shared/agent/core/AgentCoreV2.ts", "utf8");
    expect(src).toContain("chronologicalComparisonPair(multiPeriod.periods)");
    expect(src).toContain("hasExplicitComparisonRoles ? comparisonPeriods[1] : comparisonPeriods[0]");
    expect(src).toContain("hasExplicitComparisonRoles ? comparisonPeriods[0] : comparablePrevious(basePeriod)");
  });
});
