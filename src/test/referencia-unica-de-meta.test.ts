/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures parciais de banco */
// nino_goal_reference.v1 — incidente de 15/12/2026 (22h33–22h35):
//   "E para alimentação?" → andamento da meta + oferta "transformo em um próximo passo para a meta"
//   "Faça isso"           → o Nino perguntou "qual meta?"
//   "Alimentação"         → respondeu sobre a meta "Dizimo"
// A conversa inteira é refeita aqui, turno a turno, sobre as funções reais do caminho.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../supabase/functions/_shared/engine/metrics", () => ({
  computeAgentSnapshot: async () => ({
    current_month_income: 9000,
    current_month_expense: 7000,
    estimated_income_events: [],
    active_category_goals: [{
      goal_id: "g-alim", category_id: "cat-alim", category_name: "Alimentação", status: "attention",
      target_amount: 1200, actual_spend: 800, remaining_amount: 400,
      remaining_days: 15, daily_allowance: 26.67, supports_daily_budget: true,
      elapsed_days: 16, total_days: 31, projected_final_spend: 1550, projected_overage: 350,
      projection_method: "linear",
    }],
    top_category_goal: null,
  }),
}));

// O motor geral é pesado (caixa, patrimônio, dívidas); aqui só importa se ele foi chamado.
const generalNextAction = vi.fn(async () => ({ version: "nino_behavior_wealth.v1", stage: { stage: "build_wealth" }, headline: "geral" }));
vi.mock("../../supabase/functions/_shared/agent/behaviorWealth", async (original) => ({
  ...(await original() as any),
  computeNextBestAction: (...args: any[]) => (generalNextAction as any)(...args),
}));
vi.mock("../../supabase/functions/_shared/agent/changeLoop", async (original) => ({
  ...(await original() as any),
  persistNextActionRecommendation: async () => null,
}));

import { get_goal_strategy, get_next_best_action } from "../../supabase/functions/_shared/agent/tools";
import { formatGoalStrategy } from "../../supabase/functions/_shared/agent/core/DeterministicAnswersImpl";
import { goalCandidateFromContract, resolveBrainAdvisory } from "../../supabase/functions/_shared/agent/core/BrainAdvisoryBridge";
import {
  continuationPrompt, detectContinuationOffer, resolveContinuation,
} from "../../supabase/functions/_shared/agent/core/ContinuationContract";
import { structuredContinuationContract } from "../../supabase/functions/_shared/agent/core/StructuredContinuation";
import { activeGoalFromTurn, goalLabelsFromResult } from "../../supabase/functions/_shared/agent/core/GoalReference";
import {
  captureReferenceObjects, resolveStructuredReference,
} from "../../supabase/functions/_shared/agent/core/ConversationReferenceStore";

function fakeSb() {
  const tables: Record<string, any[]> = {
    // A primeira meta da lista é a de Dízimo: era ela que o motor geral escolhia.
    goals: [{ id: "g-dizimo", name: "Dizimo", kind: "savings", status: "active", target_amount: 1000, target_date: null, monthly_target: null }],
    goal_contributions: [], investments: [], shared_goals: [], shared_goal_members: [],
    categories: [{ id: "cat-alim", name: "Alimentação", slug: "alimentacao" }],
    transactions: [],
  };
  return {
    from(table: string) {
      const rows = tables[table] ?? [];
      const builder: any = {
        select: () => builder, eq: () => builder, gte: () => builder, lte: () => builder,
        in: () => builder, or: () => builder, order: () => builder, limit: () => builder, is: () => builder,
        range: () => builder, neq: () => builder, not: () => builder,
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: any) => resolve({ data: rows, error: null }),
      };
      return builder;
    },
  } as any;
}

const focus = (over: Record<string, unknown> = {}) => ({
  category: null, merchant: null, goal: null, period_expression: null, period_expressions: [], ...over,
});
const advisoryContract = (kind: string, canonical: string, f: Record<string, unknown>) => ({
  version: "conversation_turn_contract.v2", act: "answer", mode: "read", domain: "advisory",
  advisory_kind: kind, canonical_request: canonical, inherit_focus: true, focus: focus(f),
  action: null, direct_reply: null, clarification_question: null,
  resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "resolved", action: "not_applicable" },
  reference: null,
}) as any;

const OFFER_REPLY = "Meta de Alimentação: R$ 800,00 de R$ 1.200,00.\n\nSe quiser, eu transformo esse progresso em um próximo passo objetivo para a meta.";
const overviewCall = {
  tool_name: "get_goals_overview", ok: true, args: { category: "Alimentação" },
  result: { formula_version: "goals_overview.v2", items: [], category_goals: [{ name: "Alimentação", type: "category" }], shared_goals: [] },
};

describe("referência única de meta: a conversa do incidente, turno a turno", () => {
  it("turno 1: a oferta guarda a meta mostrada como dado", () => {
    const goal = activeGoalFromTurn({ focus_goal: null, tool_calls: [overviewCall] });
    expect(goal).toBe("Alimentação");
    const offer = detectContinuationOffer(OFFER_REPLY, new Date(), { goal_reference: true, active_goal: goal });
    expect(offer).toMatchObject({ action_type: "goal_next_step", requested_operation: { subject: "Alimentação" } });
  });

  it("turno 2: 'Faça isso' executa o próximo passo DA meta guardada, sem perguntar qual", async () => {
    const offer = detectContinuationOffer(OFFER_REPLY, new Date(), { goal_reference: true, active_goal: "Alimentação" });
    const cont = resolveContinuation({ text: "Faça isso", action: offer, hasPendingWrite: false });
    expect(cont.continue).toBe(true);
    expect(cont.prompt).toMatch(/meta de Alimentação/);

    const contract = structuredContinuationContract(cont.action, null);
    expect(contract).toMatchObject({ mode: "read", domain: "advisory", advisory_kind: "goal_strategy", focus: { goal: "Alimentação" } });
    const bridge = resolveBrainAdvisory(contract as any, { goal_reference: true });
    expect(bridge?.capability).toMatchObject({ required_tool: "get_goal_strategy", tool_args: { goal: "Alimentação" } });

    const out: any = await get_goal_strategy({ sb: fakeSb(), user_id: "u" } as any, bridge!.capability.tool_args as any);
    const reply = formatGoalStrategy(out.result);
    expect(reply).toMatch(/Meta de Alimentação/);
    expect(reply).toMatch(/Próximo passo:/);
    expect(reply).not.toMatch(/Dizimo/);
  });

  it("turno 3: a resposta curta 'Alimentação' vai para a meta de Alimentação, não para a primeira da lista", async () => {
    generalNextAction.mockClear();
    const contract = advisoryContract("next_best_action", "Qual o próximo passo? Alimentação", { category: "Alimentação" });
    const bridge = resolveBrainAdvisory(contract, { goal_reference: true });
    expect(bridge?.capability).toMatchObject({ required_tool: "get_next_best_action", tool_args: { goal: "Alimentação" } });

    const out: any = await get_next_best_action({ sb: fakeSb(), user_id: "u" } as any, bridge!.capability.tool_args as any);
    expect(out.ok).toBe(true);
    expect(out.result.focused_goal).toBe("Alimentação");
    expect(generalNextAction).not.toHaveBeenCalled();
    const reply = formatGoalStrategy(out.result);
    expect(reply).toMatch(/Meta de Alimentação/);
    expect(reply).not.toMatch(/Dizimo/);
  });
});

describe("referência única de meta: limites", () => {
  it("chave desligada: oferta, ponte e referências ficam como antes", () => {
    const offer = detectContinuationOffer(OFFER_REPLY, new Date(), { goal_reference: false, active_goal: "Alimentação" });
    expect(offer?.action_type).toBe("generic_analysis");
    expect(offer?.requested_operation.subject).toBeUndefined();
    const contract = advisoryContract("next_best_action", "Qual o próximo passo?", { category: "Alimentação" });
    expect(resolveBrainAdvisory(contract)?.capability.tool_args).toEqual({});
    expect(captureReferenceObjects([overviewCall])).toEqual([]);
  });

  it("oferta sem uma meta só no turno (lista de várias) continua genérica", () => {
    const many = { ...overviewCall, args: {}, result: { items: [{ name: "Dizimo" }], category_goals: [{ name: "Alimentação" }, { name: "Lazer" }] } };
    const goal = activeGoalFromTurn({ tool_calls: [many] });
    expect(goal).toBeNull();
    const offer = detectContinuationOffer(OFFER_REPLY, new Date(), { goal_reference: true, active_goal: goal });
    expect(offer?.action_type).toBe("generic_analysis");
    expect(structuredContinuationContract(offer, null)).toBeNull();
  });

  it("nome que não é meta segue para o próximo passo geral", async () => {
    generalNextAction.mockClear();
    const out: any = await get_next_best_action({ sb: fakeSb(), user_id: "u" } as any, { goal: "Mercado" });
    expect(out.ok).toBe(true);
    expect(out.result.focused_goal).toBeUndefined();
    expect(generalNextAction).toHaveBeenCalledTimes(1);
  });

  it("pergunta geral de próximo passo, sem nome, não ganha meta", () => {
    const contract = advisoryContract("next_best_action", "Qual o meu próximo passo financeiro?", {});
    expect(goalCandidateFromContract(contract)).toBeUndefined();
    expect(resolveBrainAdvisory(contract, { goal_reference: true })?.capability.tool_args).toEqual({});
  });

  it("'meta de X' na frase também conta como nome", () => {
    const contract = advisoryContract("next_best_action", "Qual o próximo passo para a meta de viagem?", {});
    expect(goalCandidateFromContract(contract)).toBe("viagem");
  });

  it("metas mostradas viram referência: 'essa meta' tem a que se ligar", () => {
    const refs = captureReferenceObjects([overviewCall], new Date(), { include_goals: true });
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ target: "goal", entity_labels: ["Alimentação"] });
    const grounded = resolveStructuredReference(
      { kind: "previous_entity", target: "goal", expression: "essa meta" } as any, refs,
    );
    expect(grounded).toMatchObject({ status: "resolved", target: "goal", entity_labels: ["Alimentação"] });
  });

  it("lê nomes de meta de todos os formatos de resultado", () => {
    expect(goalLabelsFromResult({
      items: [{ name: "Viagem" }], category_goals: [{ name: "Lazer" }], shared_goals: [{ title: "Casa" }],
      plans: [{ goalName: "Viagem" }], category_goal: { name: "Lazer" },
    })).toEqual(["Viagem", "Lazer", "Casa"]);
  });

  it("o texto do aceite carrega a meta para qualquer caminho que o leia", () => {
    const offer = detectContinuationOffer(OFFER_REPLY, new Date(), { goal_reference: true, active_goal: "Lazer" });
    expect(continuationPrompt(offer!)).toBe("Sim, faça isso: qual é o próximo passo para a meta de Lazer?");
  });
});
