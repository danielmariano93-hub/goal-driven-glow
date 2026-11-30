import { describe, expect, it } from "vitest";
import { comparisonPeriodFor, reviewPeriodFor, buildPeriodReview, type PeriodReviewInput } from "../../supabase/functions/_shared/agent/v3/PeriodReviewV3";
import { bridgeTurnSpecV3ToRuntime } from "../../supabase/functions/_shared/agent/v3/V3RuntimeBridge";
import type { TurnSpecV3 } from "../../supabase/functions/_shared/agent/v3/TurnSpecV3";

// Caso real: "Nino, me traga o relatório semanal" numa segunda (30/11/2026) respondeu
// "Seu período de 30/11 a 30/11", comparando com 29/11. Balanço de semana que começou hoje = semana passada.
const MONDAY = "2026-11-30";
const spec = (kind: string, extra: Record<string, unknown> = {}) => ({
  kind, offset: 0, extent: null, month: null, year: null, days: null, from_day: null, to_day: null, from: null, to: null, ...extra,
});

describe("Balanço semanal (period_review)", () => {
  it("semana que começou hoje vira a semana passada completa, seg a dom", () => {
    expect(reviewPeriodFor({ from: MONDAY, to: MONDAY, label: "esta semana", kind: "week" }, MONDAY))
      .toEqual({ period: { from: "2026-11-23", to: "2026-11-29", label: "semana passada", kind: "week" }, rolled_back_from: "week" });
  });

  it("caso oposto: 'hoje' numa segunda continua sendo hoje", () => {
    expect(reviewPeriodFor({ from: MONDAY, to: MONDAY, label: "hoje", kind: "day" }, MONDAY).rolled_back_from).toBeNull();
    expect(reviewPeriodFor({ from: MONDAY, to: MONDAY, label: null, kind: null }, MONDAY).rolled_back_from).toBeNull();
  });

  it("semana já em andamento (quarta) fica como pedida e compara com os mesmos dias da semana anterior", () => {
    const week = { from: MONDAY, to: "2026-12-02", label: "esta semana", kind: "week" as const };
    expect(reviewPeriodFor(week, "2026-12-02").rolled_back_from).toBeNull();
    expect(comparisonPeriodFor(week, "2026-12-02")).toMatchObject({ from: "2026-11-23", to: "2026-11-25" });
  });

  it("semana passada fechada compara com a semana anterior inteira (não com o dia anterior)", () => {
    expect(comparisonPeriodFor({ from: "2026-11-23", to: "2026-11-29", kind: "week" }, MONDAY)).toMatchObject({ from: "2026-11-16", to: "2026-11-22" });
  });

  it("mês que começou hoje vira o mês passado; 'hoje' no dia 1 não muda; meio do mês não muda", () => {
    expect(reviewPeriodFor({ from: "2026-12-01", to: "2026-12-01", kind: "month" }, "2026-12-01"))
      .toMatchObject({ period: { from: "2026-11-01", to: "2026-11-30" }, rolled_back_from: "month" });
    expect(reviewPeriodFor({ from: "2026-12-01", to: "2026-12-31", kind: "month" }, "2026-12-01").rolled_back_from).toBe("month");
    expect(reviewPeriodFor({ from: "2026-12-01", to: "2026-12-01", kind: "day" }, "2026-12-01").rolled_back_from).toBeNull();
    expect(reviewPeriodFor({ from: "2026-11-01", to: "2026-11-30", kind: "month" }, "2026-11-15").rolled_back_from).toBeNull();
  });

  it("recorte livre fechado continua comparando com os mesmos N dias imediatamente antes", () => {
    expect(comparisonPeriodFor({ from: "2026-11-10", to: "2026-11-19" }, MONDAY)).toMatchObject({ from: "2026-10-31", to: "2026-11-09" });
  });

  it("o texto avisa que trouxe a semana passada", () => {
    const input: PeriodReviewInput = {
      today: MONDAY, period: { from: "2026-11-23", to: "2026-11-29", kind: "week" }, rolled_back_from: "week",
      expense: { total: 500, categories: [{ name: "Alimentação", value: 500 }] }, income: { total: 0, categories: [] },
      comparison: null, income_baseline: null, ceilings: [], upcoming: [], donation_goal_names: [], savings_goals: [],
    };
    const review = buildPeriodReview(input);
    expect(review.blocks).toContain("A semana começou hoje, então trago o balanço da semana passada.");
    expect(review.blocks).toContain("23/11 a 29/11");
    expect(review.facts.rolled_back_from).toBe("week");
  });

  it("a ponte leva o grão do período (do spec, não do texto) até o runtime", () => {
    const turn = (kind: string): TurnSpecV3 => ({
      version: "nino_turn_spec.v3", kind: "task", response_intent: "execute", act: "new_request",
      canonical_request: "Me traga o relatório semanal", inherit_topic: false, references: [],
      tasks: [{ kind: "advisory", family: "advisory", operation: "period_review",
        periods: [{ value: "semanal", source: "current_turn", source_span: "semanal", spec: spec(kind) } as any], scenario: null, options: [] }],
    } as any);
    const now = new Date(`${MONDAY}T13:00:00Z`);
    for (const [kind, grain] of [["week", "week"], ["calendar_month", "month"], ["today", "day"]] as const) {
      const result = bridgeTurnSpecV3ToRuntime(turn(kind), now, { extended: true });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.contract.advisory_params?.period_grain).toBe(grain);
    }
  });
});
