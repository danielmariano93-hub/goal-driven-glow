import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { classifyCapability } from "../../supabase/functions/_shared/agent/core/CapabilityRouter";
import { interpret } from "../../supabase/functions/_shared/agent/parser";
import { formatGoalsOverview } from "../../supabase/functions/_shared/agent/core/DeterministicAnswersImpl";
import { categoryGoalForecast } from "../../supabase/functions/_shared/agent/tools";

// Incidente de 15/12/2026: "como está minhas metas" no meio do mês respondeu
// "*100%* de atingimento geral", porque estar abaixo do teto contava como meta cumprida.
const open = (name: string, achieved: number, target: number, extra: Record<string, unknown> = {}) => ({
  name, type: "category", target, achieved, remaining: Math.round((target - achieved) * 100) / 100, attainment_pct: null,
  period_open: true, forecast: "on_track", projection_reliable: true, projected_final_spend: Math.round(achieved * 31 / 15 * 100) / 100,
  projected_overage: 0, daily_allowance: Math.round((target - achieved) / 16 * 100) / 100, remaining_days: 16, ...extra,
});
const midDecember = (category_goals: unknown[], extra: Record<string, unknown> = {}) => ({
  formula_version: "goals_overview.v4", month: "2026-12", day_of_month: 15,
  month_progress: { day_of_month: 15, days_in_month: 31, days_left: 16 },
  items: [], shared_goals: [], previous_month: null, category_goals,
  in_progress: {
    spending_goals: category_goals.length,
    on_track: (category_goals as any[]).filter((c) => c.forecast === "on_track").length,
    attention: 0, at_risk: (category_goals as any[]).filter((c) => c.forecast === "at_risk").length, exceeded: 0,
  },
  overall_attainment_pct: null, ...extra,
});

describe("metas no meio do mês (incidente de 15/12)", () => {
  it("não diz 100% de atingimento: diz quanto falta do mês e para onde o ritmo leva", () => {
    const text = formatGoalsOverview(midDecember([
      open("Alimentação", 272.71, 514.89, { projected_final_spend: 480.2 }),
      open("Lazer", 299.06, 1165.08, { projected_final_spend: 640 }),
      open("Transporte", 507.42, 1159.1, { projected_final_spend: 1050 }),
    ]));
    expect(text).not.toMatch(/atingimento|100%/);
    expect(text).toMatch(/^🎯 Faltam \*16 dias\* para dezembro acabar\./);
    expect(text).toMatch(/No ritmo atual, as 3 metas de gasto devem fechar dentro do limite\./);
    expect(text).toMatch(/• \*Alimentação\*: R\$\s?272,71 de R\$\s?514,89 \(53%\)\. No ritmo atual, fecha em cerca de R\$\s?480,20, dentro do limite\./);
  });

  it("meta que vai estourar mostra a projeção e quanto por dia segura o limite", () => {
    const text = formatGoalsOverview(midDecember([
      open("Alimentação", 400, 514.89, { forecast: "at_risk", projected_final_spend: 826.67, projected_overage: 311.78, daily_allowance: 7.18 }),
      open("Transporte", 507.42, 1159.1, { projected_final_spend: 1050 }),
    ]));
    expect(text).toMatch(/No ritmo atual, \*1 de 2\* metas de gasto devem fechar dentro do limite\./);
    expect(text).toMatch(/• \*Alimentação\*: .*fecha em R\$\s?826,67, R\$\s?311,78 acima do limite\. Para segurar, gaste até R\$\s?7,18 por dia\./);
  });

  it("meta que já passou do teto diz quanto passou", () => {
    const text = formatGoalsOverview(midDecember([open("Lazer", 1200, 1000, { forecast: "exceeded", remaining: -200 })]));
    expect(text).toMatch(/• \*Lazer\*: R\$\s?1\.200,00 de R\$\s?1\.000,00 \(120%\)\. Já passou R\$\s?200,00 do limite\./);
    expect(text).toMatch(/No ritmo atual, \*0 de 1\* metas/);
  });

  it("meta de guardar continua com o percentual de progresso", () => {
    const text = formatGoalsOverview(midDecember([open("Transporte", 507.42, 1159.1)], {
      items: [{ name: "Viagem", target: 1000, achieved: 500, attainment_pct: 50, remaining: 500 }],
      overall_attainment_pct: 50,
    }));
    expect(text).toMatch(/• Viagem: R\$\s?500,00 de R\$\s?1\.000,00 \(50%\)\. Falta R\$\s?500,00\./);
    expect(text).toMatch(/sua meta de gasto deve fechar dentro do limite/);
  });

  it("lê o status do motor da meta como projeção", () => {
    expect(categoryGoalForecast("on_track", 100, 500)).toBe("on_track");
    expect(categoryGoalForecast("scheduled", 0, 500)).toBe("on_track");
    expect(categoryGoalForecast("attention", 450, 500)).toBe("attention");
    expect(categoryGoalForecast("at_risk", 300, 500)).toBe("at_risk");
    expect(categoryGoalForecast("exceeded", 600, 500)).toBe("exceeded");
    expect(categoryGoalForecast("on_track", 600, 500)).toBe("exceeded");
    expect(categoryGoalForecast("limit_reached", 500, 500)).toBe("at_limit");
    expect(categoryGoalForecast("completed_ok", 400, 500)).toBe("closed");
  });

  it("a ferramenta tira tetos em andamento da média e manda a projeção", () => {
    const src = readFileSync("supabase/functions/_shared/agent/tools.ts", "utf8");
    expect(src).toMatch(/category_goals: categoryItems\.map\(\(c\) => \(c\.period_open \? \{ \.\.\.c, attainment_pct: null \} : c\)\)/);
    expect(src).toMatch(/projected_final_spend: Math\.round/);
  });

  it("'como está minhas metas' vai para a leitura canônica das metas, não para a conversa livre", () => {
    for (const q of ["Nino, me diga também como está minhas metas", "como anda minhas metas?", "como estão minhas metas?", "como andam as metas"]) {
      expect(classifyCapability(q, interpret(q), null), q).toMatchObject({ name: "goals_overview", required_tool: "get_goals_overview" });
    }
  });
});
