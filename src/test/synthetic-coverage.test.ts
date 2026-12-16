/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { forbiddenMention, repeatedLines, scoreScenario } from "../../supabase/functions/_shared/synthetic/score.mjs";
import { buildPlan, contextFor, coveragePlan, coveragePriority, refDate } from "../../supabase/functions/_shared/synthetic/plan.mjs";
import { SCENARIOS } from "../../supabase/functions/_shared/synthetic/scenarios.mjs";
import { buildWeeklyReport, shouldSendReport, toolCoverageGaps } from "../../supabase/functions/_shared/synthetic/report.mjs";
import { scheduleSentence } from "@/lib/admin/qualidade";

// Resposta real de 15/12, 21:55 (pedido: "próximo passo objetivo para a meta de lazer"). Só a resposta do Nino, sem dado
// pessoal além dos nomes das metas.
const REAL_REPLY = [
  "🎯 Dizimo: faltam R$ 1,00. Definir um prazo é o que transforma isso em plano.",
  "",
  "• De onde tirar: Ajuste em Sem categoria — R$ 742,09 por mês.",
  "• De onde tirar: Ajuste em Sem categoria — R$ 163,92 por mês.",
  "• Coloque limite em Dívidas e empréstimos: Trazer Dívidas e empréstimos de volta ao seu padrão libera R$ 1.796,02 por mês para a meta. Posso criar esse limite com você.",
  "Próximo passo: Escolha uma data para o alvo e eu monto o plano mês a mês.",
].join("\n");

const ref = refDate("2026-12-15");
const M01 = SCENARIOS.find((s: any) => s.id === "M01");
const gastador = contextFor("gastador_lazer", ref);

describe("cenários de metas por nome (falha real de 15/12)", () => {
  it("o perfil que espelha a conta real tem a meta Dízimo e as metas de gasto Alimentação e Lazer", () => {
    expect(gastador.spec.goals.map((g: any) => g.name)).toEqual(["Dízimo"]);
    expect(gastador.spec.spending_goals.map((g: any) => g.category)).toEqual(["Alimentação", "Lazer"]);
  });

  it("M01 repete a conversa real: resumo das metas, depois o próximo passo da meta de lazer", () => {
    expect(M01.applies(gastador.ctx)).toBe(true);
    expect(M01.turns(gastador.ctx)).toEqual(["como estão minhas metas?", "me traga uma sugestão de próximo passo objetivo para a meta de lazer"]);
  });

  it("a resposta real é reprovada: falou de Dízimo em vez de Lazer e repetiu item com valores diferentes", () => {
    const res = scoreScenario({ expect: M01.expect(gastador.ctx), replies: [REAL_REPLY], state: { txs: [] }, truth: gastador.truth, level: M01.level, today: "2026-12-15", known: gastador.known, asked: M01.turns(gastador.ctx) });
    expect(res.verdict).toBe("WRONG");
    expect(res.layers.entidade).toBe("WRONG");
    expect(res.layers.coerencia).toBe("repetiu_itens");
  });

  it("uma resposta certa sobre Lazer passa, mesmo citando o Dízimo depois", () => {
    const good = "Lazer está em R$ 299,06 de R$ 1.500,00. Para fechar o mês dentro do limite, gaste até R$ 40,00 por dia em lazer até o dia 31. O que sobrar pode ir para o Dízimo.";
    const res = scoreScenario({ expect: M01.expect(gastador.ctx), replies: [good], state: { txs: [] }, truth: gastador.truth, level: M01.level, today: "2026-12-15", known: gastador.known, asked: M01.turns(gastador.ctx) });
    expect(res.verdict).toBe("CORRECT");
  });

  it("perguntar de volta repetindo o nome da meta não conta como resposta (achado da 1ª rodada diária)", () => {
    const M02 = SCENARIOS.find((s: any) => s.id === "M02");
    const ask = "🎯 Quando você diz “meta de lazer”, qual meta você quer dizer?";
    const res = scoreScenario({ expect: M02.expect(gastador.ctx), replies: [ask], state: { txs: [] }, truth: gastador.truth, level: M02.level, today: "2026-12-15", known: gastador.known, asked: M02.turns(gastador.ctx) });
    expect(res.verdict).toBe("MISS");
    expect(res.why).toBe("pediu esclarecimento");
  });

  it("o relatório mostra a fala que falhou, não a abertura da conversa", () => {
    const row = { scenario_id: "M01", area: "metas_nome", verdict: "WRONG", why: "x", turns: ["como estão minhas metas?", "próximo passo da meta de lazer"] };
    const t = buildWeeklyReport({ summary: { total: 1, ok: 0, ok_rate: 0, wrong: 1, infra: 0, by: { WRONG: 1 } }, results: [row] });
    expect(t).toContain("ex.: “próximo passo da meta de lazer”");
  });

  it("a família M entra no plano para os perfis certos", () => {
    const plan = buildPlan({ only: ["M01", "M02", "M03", "M04", "M05", "M06", "M07"] }, ref);
    const personas = new Set(plan.map((d: any) => d.persona_id));
    expect(personas.has("gastador_lazer")).toBe(true);
    expect(plan.filter((d: any) => d.scenario_id === "M01").every((d: any) => ["clt_estavel", "poupador", "gastador_lazer"].includes(d.persona_id))).toBe(true);
    expect(plan.length).toBeGreaterThan(10);
  });
});

describe("checagens de coerência", () => {
  it("acha a linha repetida que só muda o valor", () => {
    expect(repeatedLines(REAL_REPLY)).toEqual(["• De onde tirar: Ajuste em Sem categoria — R$ 163,92 por mês."]);
  });
  it("não confunde semanas, meses ou rótulos curtos com repetição", () => {
    const ok = "Semana 1: R$ 120,00 em mercado\nSemana 2: R$ 80,00 em mercado\nLazer:\nLazer:\nEm novembro você gastou R$ 10,00 a menos que em outubro.";
    expect(repeatedLines(ok)).toEqual([]);
  });
  it("outra meta só conta como erro se vier antes da pedida ou se a pedida nem aparecer", () => {
    expect(forbiddenMention("Dízimo: faltam R$ 1,00", ["Dízimo"], ["Lazer"])).toBe("Dízimo");
    expect(forbiddenMention("Lazer vai bem. Depois, o Dízimo.", ["Dízimo"], ["Lazer"])).toBeNull();
    expect(forbiddenMention("Dizimo primeiro, depois lazer", ["Dízimo"], ["Lazer"])).toBe("Dízimo");
    expect(forbiddenMention("Mercado em dia", ["Dízimo"], ["Mercado"])).toBeNull();
  });
});

describe("rodada diária por cobertura", () => {
  const plan = buildPlan({ styles: "all" }, ref);
  const ids = [...new Set(plan.map((d: any) => d.scenario_id))];

  it("passa por todos os cenários antes de repetir um", () => {
    const out = coveragePlan(plan, { sample: ids.length + 5, seed: 42 });
    const first = out.slice(0, ids.length).map((d: any) => d.scenario_id);
    expect(new Set(first).size).toBe(ids.length);
    expect(out).toHaveLength(ids.length + 5);
  });

  it("começa pela prioridade e é estável com a mesma semente", () => {
    const a = coveragePlan(plan, { sample: 40, seed: 7, priority: ["M01", "Q01"] });
    const b = coveragePlan(plan, { sample: 40, seed: 7, priority: ["M01", "Q01"] });
    expect(a.slice(0, 2).map((d: any) => d.scenario_id)).toEqual(["M01", "Q01"]);
    expect(a).toEqual(b);
    expect(coveragePlan(plan, { sample: 40, seed: 8 })).not.toEqual(coveragePlan(plan, { sample: 40, seed: 9 }));
  });

  it("em poucos dias cobre a bateria inteira com 40 conversas por dia", () => {
    const seen = new Set<string>();
    let recent: any[] = [];
    let days = 0;
    while (seen.size < ids.length && days < 10) {
      days++;
      const at = new Date(Date.UTC(2026, 11, days)).toISOString();
      const out = coveragePlan(plan, { sample: 40, seed: days, priority: coveragePriority(recent, ids) });
      out.forEach((d: any) => seen.add(d.scenario_id));
      recent = recent.concat(out.map((d: any) => ({ scenario_id: d.scenario_id, verdict: "CORRECT", at })));
    }
    expect(seen.size).toBe(ids.length);
    expect(days).toBeLessThanOrEqual(Math.ceil(ids.length / 40) + 1);
  });

  it("prioridade: falha no teste mais recente primeiro, depois quem está há mais tempo sem teste", () => {
    const recent = [
      { scenario_id: "A", verdict: "WRONG", at: "2026-12-10T00:00:00Z" },
      { scenario_id: "A", verdict: "MISS", at: "2026-12-11T00:00:00Z" },
      { scenario_id: "B", verdict: "WRONG", at: "2026-12-10T00:00:00Z" },
      { scenario_id: "B", verdict: "CORRECT", at: "2026-12-12T00:00:00Z" },
      { scenario_id: "C", verdict: "CORRECT", at: "2026-12-01T00:00:00Z" },
      { scenario_id: "Z", verdict: "WRONG", at: "2026-12-12T00:00:00Z" },
    ];
    expect(coveragePriority(recent, ["A", "B", "C", "D"])).toEqual(["A", "D", "C", "B"]);
  });
});

describe("relatório: o que clientes usam e a bateria não testa", () => {
  const rows = [
    { user_id: "real", tools_used: ["get_goal_strategy", "analyze_spending"] },
    { user_id: "real", tools_used: ["get_goal_strategy"] },
    { user_id: "syn", tools_used: ["analyze_spending"] },
    { user_id: "real", tools_used: null },
  ];
  it("lista só as ferramentas sem teste, por uso real", () => {
    expect(toolCoverageGaps(rows, ["syn"])).toEqual([{ tool: "get_goal_strategy", real: 2 }]);
  });
  it("a rodada diária só manda WhatsApp quando há algo a olhar", () => {
    expect(shouldSendReport({ wrong: 0, infra: 0, ok_rate: 0.97 }, { quiet: true })).toBe(false);
    expect(shouldSendReport({ wrong: 1, infra: 0, ok_rate: 0.97 }, { quiet: true })).toBe(true);
    expect(shouldSendReport({ wrong: 0, infra: 0, ok_rate: 0.85 }, { quiet: true })).toBe(true);
    expect(shouldSendReport({ wrong: 0, infra: 0, ok_rate: 1 }, { quiet: true, gaps: [{ tool: "x", real: 1 }] })).toBe(true);
    expect(shouldSendReport({ wrong: 0, infra: 0, ok_rate: 1 }, { quiet: false })).toBe(true);
  });
  it("o relatório avisa em palavras simples o que falta cobrir", () => {
    const text = buildWeeklyReport({ summary: { total: 40, correct: 40, wrong: 0, miss: 0, infra: 0, ok_rate: 1 }, results: [], plannedTotal: 40, dateLabel: "16/12", runId: "r1", gaps: [{ tool: "get_goal_strategy", real: 2 }], coverage: true });
    expect(text).toMatch(/Clientes usaram e a bateria não testou/);
    expect(text).not.toMatch(/get_goal_strategy/);
  });
  it("o painel descreve a rodada diária", () => {
    expect(scheduleSentence({ enabled: true, every_hours: 24, last_enqueued_at: null, schedule_kind: "daily", schedule_hour: 3, sample_size: 40 } as any)).toMatch(/^Todo dia às 3h .*40 conversas/);
  });
});
