import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { closedMonthOf } from "../../supabase/functions/_shared/agent/core/IRCapabilityAdapter";
import { classifyCapability, goalClosedMonthFromText, isHabitListQuestion } from "../../supabase/functions/_shared/agent/core/CapabilityRouter";
import { interpret } from "../../supabase/functions/_shared/agent/parser";
import { formatGoalMonthResult, formatHabits } from "../../supabase/functions/_shared/agent/core/HabitGoalAnswers";
import { formatGoalsOverview } from "../../supabase/functions/_shared/agent/core/DeterministicAnswersImpl";
import { resolveV2DeterministicReadCapability } from "../../supabase/functions/_shared/agent/core/V2DeterministicHumanGate";

const norm = (t: string) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9\s?]/g, " ").replace(/\s+/g, " ").trim();

describe("incidente 02/12 — economia de novembro com as metas", () => {
  it("mês inteiro já fechado vira o fechamento das metas; mês atual e recortes parciais não", () => {
    expect(closedMonthOf({ from: "2026-11-01", to: "2026-11-30" }, "2026-12-02")).toBe("2026-11");
    expect(closedMonthOf({ from: "2026-12-01", to: "2026-12-31" }, "2026-12-02")).toBeNull();
    expect(closedMonthOf({ from: "2026-11-01", to: "2026-11-15" }, "2026-12-02")).toBeNull();
    expect(closedMonthOf({ from: "2026-10-01", to: "2026-11-30" }, "2026-12-02")).toBeNull();
    expect(closedMonthOf(null, "2026-12-02")).toBeNull();
  });
  it("resposta usa os números do fechamento, com uma linha por meta", () => {
    const text = formatGoalMonthResult({
      engine: "get_goal_month_result", month: "2026-11", closed: true, met: 4, total: 4, savings_total: 1984.77,
      goals: [
        { name: "Transporte", limit: 958.61, actual: 907.61, met: true, savings: 690.07 },
        { name: "Alimentação", limit: 681.77, actual: 572.1, met: true, savings: 401.85 },
      ],
    })!;
    expect(text).toMatch(/Em novembro, você cumpriu \*4 de 4\* metas e economizou \*R\$\s?1\.984,77\* frente à sua referência/);
    expect(text).toMatch(/\n\n• \*Transporte\*: R\$\s?907,61 de R\$\s?958,61 \(economia de R\$\s?690,07 frente à referência\)\n• \*Alimentação\*/);
  });
  it("mês ainda aberto não inventa fechamento", () => {
    expect(formatGoalMonthResult({ engine: "get_goal_month_result", month: "2026-12", closed: false })).toMatch(/ainda não fechou/);
  });
});

describe("incidente 02/12 — 'E objetivos?' no início do mês", () => {
  it("dízimo por % da renda sem renda no mês não vira 'R$ 0 de R$ 0'", () => {
    const text = formatGoalsOverview({
      month: "2026-12", overall_attainment_pct: 100,
      items: [{ name: "Dizimo", target_pending: true, target: 0, achieved: 0, attainment_pct: 0, remaining: 0 }],
      category_goals: [{ name: "Transporte", target: 1159.1, achieved: 0, remaining: 1159.1 }],
      shared_goals: [],
      previous_month: { month: "2026-11", met: 4, total: 4, savings_total: 1984.77 },
    });
    expect(text).not.toMatch(/R\$\s?0,00 de R\$\s?0,00/);
    expect(text).toMatch(/Dizimo: o valor do mês aparece quando a renda de dezembro entrar/);
    expect(text).toMatch(/Dezembro acabou de começar\. Em novembro, você cumpriu \*4 de 4\* metas e economizou \*R\$\s?1\.984,77\*/);
  });
  it("sem fechamento anterior, segue a visão geral de sempre", () => {
    const text = formatGoalsOverview({ month: "2026-12", overall_attainment_pct: 50, items: [{ name: "Viagem", target: 1000, achieved: 500, attainment_pct: 50, remaining: 500 }], category_goals: [], shared_goals: [] });
    expect(text).toMatch(/^Visão geral das suas metas: 50% de atingimento geral\./);
  });
  it("a ferramenta tira o alvo pendente da média e traz o mês anterior nos dias 1 a 5", () => {
    const src = readFileSync("supabase/functions/_shared/agent/tools.ts", "utf8");
    expect(src).toMatch(/const targetPending = goal\.kind === "donation" && goal\.donation_mode === "income_percent" && scopedIncome <= 0/);
    expect(src).toMatch(/const scored = \[\.\.\.items\.filter\(\(item\) => !item\.target_pending\), \.\.\.categoryItems\.filter\(\(c\) => !c\.period_open\)\]/);
    expect(src).toMatch(/dayOfMonth <= 5 && categoryItems\.length/);
  });
});

describe("simulação 02/12 — economia das metas pelo texto, sem depender do modelo", () => {
  const today = "2026-12-02";
  it("frases de resultado num mês fechado viram o mês do fechamento", () => {
    expect(goalClosedMonthFromText(norm("quanto eu economizei em novembro com as metas?"), today)).toBe("2026-11");
    expect(goalClosedMonthFromText(norm("como fecharam minhas metas de gasto em novembro?"), today)).toBe("2026-11");
    expect(goalClosedMonthFromText(norm("bati as metas do mês passado?"), today)).toBe("2026-11");
    expect(goalClosedMonthFromText(norm("economia de outubro com as metas"), today)).toBe("2026-10");
    expect(goalClosedMonthFromText(norm("quanto economizei em dezembro com as metas?"), "2027-01-10")).toBe("2026-12");
    expect(goalClosedMonthFromText(norm("bati as metas do mês passado?"), "2027-01-10")).toBe("2026-12");
  });
  it("mês atual, pedido de plano, criação e perguntas sem meta ficam de fora", () => {
    for (const q of ["quanto economizei em dezembro com as metas?", "quanto preciso economizar em janeiro para a meta?", "cria uma meta de mercado para janeiro",
      "quanto economizei em novembro?", "como estão minhas metas?", "quero bater a meta de novembro"]) {
      expect(goalClosedMonthFromText(norm(q), today), q).toBeNull();
    }
  });
  it("bateria de 15/12: erro de digitação ainda pede o fechamento; total gasto com a meta só como contexto não", () => {
    const dec15 = "2026-12-15";
    expect(goalClosedMonthFromText(norm("quatno eu economziei em novembro com as metas?"), dec15)).toBe("2026-11");
    expect(goalClosedMonthFromText(norm("quanto econmizei em novembro com as metas?"), dec15)).toBe("2026-11");
    for (const q of [
      "me diz o total gasto em novembro, tô tentando fechar a meta e pagar duas dívidas",
      "me diz o total gasto em novembro tô tentando fechar a meta e pagar duas dívidas",
      "quanto gastei em novembro? quero ver se fechei a meta",
      "qual o total de gastos de novembro, pensando nas metas",
    ]) {
      expect(goalClosedMonthFromText(norm(q), dec15), q).toBeNull();
    }
    // Perguntar a economia das metas continua indo para o fechamento, mesmo citando gastos.
    expect(goalClosedMonthFromText(norm("quanto economizei com as metas em novembro, olhando meus gastos?"), dec15)).toBe("2026-11");
  });
  it("vai para a leitura canônica get_goal_month_result com o mês", () => {
    const q = "quanto eu economizei no mês passado com as metas?"; // relativo: não depende do mês em que o teste roda
    const cap = classifyCapability(q, interpret(q), null);
    expect(cap).toMatchObject({ name: "goal_month_result", required_tool: "get_goal_month_result", execution: "deterministic" });
    expect(cap.tool_args?.month).toMatch(/^\d{4}-\d{2}$/);
    expect(resolveV2DeterministicReadCapability(q)?.required_tool).toBe("get_goal_month_result");
  });
});

describe("incidente 02/12 — hábitos", () => {
  it("reconhece pedidos de LISTA de hábitos e deixa de fora criar/apagar e evolução financeira", () => {
    for (const q of ["Nino, quais são os hábitos que eu tenho cadastrados ?", "quais meus hábitos", "quantos hábitos eu tenho?", "me mostra meus hábitos", "hábitos cadastrados"]) {
      expect(isHabitListQuestion(norm(q)), q).toBe(true);
    }
    for (const q of ["quero criar um hábito de ler", "cadastra o hábito de tomar vitamina", "apaga o hábito ler", "meus hábitos financeiros melhoraram?"]) {
      expect(isHabitListQuestion(norm(q)), q).toBe(false);
    }
  });
  it("a pergunta real vai para a leitura canônica list_habits (não para a conversa livre)", () => {
    const q = "Nino, quais são os hábitos que eu tenho cadastrados ?";
    expect(classifyCapability(q, interpret(q), null)).toMatchObject({ name: "habits_list", required_tool: "list_habits", execution: "deterministic" });
    expect(resolveV2DeterministicReadCapability(q)?.required_tool).toBe("list_habits");
  });
  it("lista todos os hábitos ativos, com meta e gatilho, e avisa da cópia", () => {
    const text = formatHabits({
      engine: "list_habits", count: 5, duplicates: ["Ler"],
      habits: [
        { title: "Tomar Whey e Creatina", cue: "Durante o dia", weekly_target: null },
        { title: "Tomar vitamina", cue: "Durante o dia" },
        { title: "Treinar", cue: "Durante o dia" },
        { title: "Ler", cue: "Manhã · depois do café", quantity_target: 5, quantity_unit: "páginas" },
        { title: "Beber água", cue: "Durante o dia", quantity_target: 1.5, quantity_unit: "litros" },
      ],
    })!;
    expect(text).toMatch(/^🎯 Você tem 5 hábitos ativos:/);
    expect(text).toMatch(/• \*Beber água\*: 1,5 litros, durante o dia/);
    expect(text).toMatch(/• \*Tomar Whey e Creatina\*/);
    expect(text).toMatch(/"Ler" está cadastrado duas vezes/);
  });
});

describe("incidente 02/12 — fechamento do mês legível no WhatsApp", () => {
  it("uma linha por meta com respiro, total e pergunta separados", () => {
    const src = readFileSync("supabase/functions/_shared/proactive/spendingGoalSituations.ts", "utf8");
    expect(src).toMatch(/summaries\.map\(\(s\) => `• \$\{s\.text\}`\)\.join\("\\n\\n"\)/);
    expect(src).toMatch(/\\n\\nNo total, a economia frente à sua referência foi de \*\$\{brl\(savings\)\}\*\.\\n\\nQuer direcionar/);
    expect(src).toMatch(/const closed = closedMonthGoalResults\(sg, month\)/);
  });
});
