import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { semanticInterpreterV3PromptInfo } from "../../supabase/functions/_shared/agent/v3/SemanticInterpreterV3";

// A instrução enxuta só vale com `interpreter_prompt_lean_v1` (piloto: usuários sintéticos).
// Estes testes garantem que ela é menor e ainda carrega as regras que nasceram de falhas reais.
const src = readFileSync("supabase/functions/_shared/agent/v3/SemanticInterpreterV3.ts", "utf8");
const lean = src.slice(src.indexOf("const SYSTEM_LEAN = `"), src.indexOf("export type InterpreterPromptVariant"));

describe("instrução enxuta do interpretador", () => {
  it("é bem menor que a completa e tem impressão digital própria", () => {
    const full = semanticInterpreterV3PromptInfo("full");
    const short = semanticInterpreterV3PromptInfo("lean");
    expect(short.chars).toBeLessThan(full.chars * 0.65);
    expect(short.fingerprint).not.toBe(full.fingerprint);
    expect(semanticInterpreterV3PromptInfo()).toEqual(full);
  });

  it("mantém as regras de forma do turno e de registro", () => {
    expect(lean).toContain("PROIBIDO kind=task com tasks=[]");
    expect(lean).toContain("write.action=transaction.create");
    expect(lean).toContain("${ACTION_KINDS.join(\", \")}");
    expect(lean).toContain("NUNCA goal.create");
  });

  it("mantém o contexto: seguimento com marcador, muletas, frase completa e contexto incidental", () => {
    expect(lean).toMatch(/Seguimento só quando a frase COMEÇA com marcador/);
    expect(lean).toMatch(/IGNORE muletas no começo e no fim/);
    expect(lean).toMatch(/NÃO é seguimento: agradecimento, saudação/);
    expect(lean).toMatch(/NÃO herda categoria, estabelecimento nem cartão/);
    expect(lean).toMatch(/Contexto incidental não é o pedido/);
    expect(lean).toContain("period_shift_hint");
  });

  it("mantém as metas: meta de gasto da categoria nunca responde com outra meta", () => {
    expect(lean).toMatch(/metric=goal_progress value, filtro category/);
    expect(lean).toMatch(/Nunca responda com outra meta/);
  });

  it("mantém o vocabulário fechado de períodos e a prioridade da comparação sobre o resumo", () => {
    for (const k of ["same_days_previous_month", "calendar_month", "rolling_days", "previous_rolling_days", "day_range", "since_day", "explicit_range", "named_month"]) {
      expect(lean).toContain(k);
    }
    expect(lean).toMatch(/é compare, NUNCA period_review/);
  });

  it("mantém as métricas que já confundiram o Nino", () => {
    for (const m of ["benefit_balance", "card_invoice", "future_installments", "debt_balance", "financial_health", "transaction_list", "unavailable_dimension", "explain_message", "current_insight"]) {
      expect(lean).toContain(m);
    }
  });
});

describe("instrução enxuta: falhas da bateria ampla de 17/12", () => {
  it("comparação sempre leva comparison preenchido (P01/P02 caíram em task_0_comparison_required)", () => {
    expect(lean).toMatch(/operation=compare EXIGE comparison preenchido/);
    expect(lean).toContain('"baseline_kind":"period"');
  });
  it("'antes' e 'mês anterior' contam como o mês anterior na comparação", () => {
    expect(lean).toMatch(/"mês anterior", "mesmo período", "antes"\) = operation=compare/);
  });
  it("economizar é onde o dinheiro pesou no último mês, não plano de metas (D01)", () => {
    expect(lean).toMatch(/Não é spending_goal_plan nem next_best_action/);
  });
});
