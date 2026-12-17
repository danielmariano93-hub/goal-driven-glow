// Rodada sintética de 16/12/2026 (M02, persona CLT, estilos prolixo e áudio): "qual o próximo passo pra eu
// cumprir a meta de mercado?" recebeu "você está no ritmo certo" / "termina dentro do limite", com média de
// R$ 48,51 por dia contra R$ 8,26 por dia que ainda cabiam, e a resposta não dizia "Mercado".
import { describe, expect, it } from "vitest";
import { categoryGoalNextStep } from "../../supabase/functions/_shared/agent/tools";
import { formatGoalStrategy } from "../../supabase/functions/_shared/agent/core/DeterministicAnswersImpl";
import { isGoalNextStepOffer } from "../../supabase/functions/_shared/agent/core/GoalReference";
import { offerGoalFromReply } from "../../supabase/functions/_shared/agent/core/DialogueState";
import { guardComposedReply } from "../../supabase/functions/_shared/agent/v3/ConversationalComposerV3";

const mercado = (over: Record<string, unknown> = {}) => categoryGoalNextStep({
  name: "Mercado", target: 900, achieved: 776.1, remaining_days: 15, elapsed_days: 16,
  daily_allowance: 8.26, projected_final_spend: 880, projected_overage: 0, projection_reliable: true,
  forecast: "on_track", ...over,
});

const composeInput = (step: any) => ({
  kind: "advisory",
  channel: "whatsapp",
  user_text: "qual o próximo passo pra eu cumprir a meta de mercado?",
  history: [],
  relationship_context: null,
  deterministic_body: formatGoalStrategy(step),
  evidence: [step],
  allow_offer: true,
  capture_memory: false,
  today: "2026-12-16",
}) as never;

describe("meta de gasto: ritmo acima do que cabe por dia", () => {
  it("o próximo passo pede para reduzir, mesmo com a projeção do motor dentro do limite", () => {
    const step = mercado();
    expect(step.category_goal.pace_above_allowance).toBe(true);
    expect(step.category_goal.next_action).toMatch(/^Gaste no máximo R\$ 8,26 por dia em Mercado/);
    const body = formatGoalStrategy(step);
    expect(body).toMatch(/48,51 por dia, acima do que cabe por dia/);
    expect(body).not.toMatch(/fecha em .*dentro do limite/);
  });

  it("ritmo abaixo do que cabe continua dizendo que fecha dentro do limite", () => {
    const step = categoryGoalNextStep({
      name: "Mercado", target: 900, achieved: 300, remaining_days: 15, elapsed_days: 16,
      daily_allowance: 40, projected_final_spend: 600, projected_overage: 0, forecast: "on_track",
    });
    expect(step.category_goal.pace_above_allowance).toBe(false);
    expect(formatGoalStrategy(step)).toMatch(/fecha em .*dentro do limite/);
  });

  it("o texto reescrito não pode dizer 'no ritmo certo' nem 'termina dentro do limite'", () => {
    const input = composeInput(mercado());
    for (const text of [
      "Você está no ritmo certo em Mercado: gastando R$ 48,51 por dia. Dá pra gastar até R$ 8,26 por dia.",
      "Em Mercado você já gastou R$ 776,10 e, mantendo esse gasto diário, você termina dentro do limite.",
    ]) {
      expect(guardComposedReply({ text, input }).violations).toContain("goal_status_contradicts_evidence");
    }
  });

  it("condição ('pra fechar dentro do limite') não é afirmação", () => {
    const text = "Em Mercado, pra fechar dentro do limite, gaste no máximo R$ 8,26 por dia; hoje a média é R$ 48,51.";
    expect(guardComposedReply({ text, input: composeInput(mercado()) }).violations).not.toContain("goal_status_contradicts_evidence");
  });

  it("'no ritmo atual, fecha acima' descreve a projeção e passa", () => {
    const text = "Em Mercado, no ritmo atual de R$ 48,51 por dia o limite estoura; cabe R$ 8,26 por dia.";
    expect(guardComposedReply({ text, input: composeInput(mercado()) }).violations).not.toContain("goal_status_contradicts_evidence");
  });

  it("a resposta sobre a meta tem de dizer o nome da meta", () => {
    const text = "Você já gastou R$ 776,10 e dá para gastar até R$ 8,26 por dia nos próximos 15 dias.";
    expect(guardComposedReply({ text, input: composeInput(mercado()) }).violations).toContain("goal_name_missing");
    const named = "Na meta de mercado você já gastou R$ 776,10; dá para gastar até R$ 8,26 por dia.";
    expect(guardComposedReply({ text: named, input: composeInput(mercado()) }).violations).not.toContain("goal_name_missing");
  });
});

describe("oferta de próximo passo para várias metas", () => {
  it("'nessas metas' é oferta sem meta: o 'pode fazer' pergunta qual", () => {
    const sentence = "Quer que eu defina um próximo passo para avançar nessas metas?";
    expect(isGoalNextStepOffer(sentence)).toBe(true);
    const catalog = [{ name: "Mercado", kind: "spending" }, { name: "Reserva de emergência", kind: "saving" }] as never;
    expect(offerGoalFromReply(`Resumo das metas.\n\n${sentence}`, catalog)).toEqual({ goal: null });
  });
});

describe("oferta de próximo passo que diz a meta pelo nome, sem a palavra 'meta' (M06, telegráfico)", () => {
  const catalog = [{ name: "Mercado", kind: "spending" }, { name: "Reserva de emergência", kind: "saving" }] as never;

  it("pergunta de próximo passo com o nome de UMA meta é oferta para essa meta", () => {
    const reply = "Já está em 86% no Mercado.\n\nQuer que eu crie um próximo passo para avançar na reserva de emergência?";
    expect(offerGoalFromReply(reply, catalog)).toEqual({ goal: "Reserva de emergência" });
  });

  it("sem pergunta, sem 'próximo passo' ou com duas metas não vira oferta", () => {
    expect(offerGoalFromReply("O próximo passo da reserva de emergência é guardar R$ 500.", catalog)).toBeNull();
    expect(offerGoalFromReply("Quer que eu olhe a reserva de emergência?", catalog)).toBeNull();
    expect(offerGoalFromReply("Quer um próximo passo para o mercado e a reserva de emergência?", catalog)).toBeNull();
  });
});

describe("oferta de próximo passo sem 'meta' e sem nome (K03, rodada de 17/12)", () => {
  const catalog = [{ name: "Alimentação", kind: "spending" }, { name: "Lazer", kind: "spending" }, { name: "Dízimo", kind: "saving" }] as never;

  it("'Quer que eu transforme esse progresso em um próximo passo objetivo?' é oferta sem meta (o sim pergunta qual)", () => {
    const reply = "As duas metas de gasto estão no ritmo.\n\nQuer que eu transforme esse progresso em um próximo passo objetivo?";
    expect(offerGoalFromReply(reply, catalog)).toEqual({ goal: null });
  });

  it("afirmação sobre o próximo passo, sem oferta, continua sem virar oferta", () => {
    expect(offerGoalFromReply("O próximo passo é guardar R$ 100 este mês.", catalog)).toBeNull();
    expect(offerGoalFromReply("Qual é o próximo passo que você imagina?", catalog)).toBeNull();
  });
});
