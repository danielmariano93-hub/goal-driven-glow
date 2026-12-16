/* eslint-disable @typescript-eslint/no-explicit-any -- banco e interpretador falsos */
// nino_dialogue_state.v1 — portão de aceite da mudança estrutural.
// Conversas de várias mensagens passam por handleTurnV2 de verdade (rota, contrato,
// ferramentas, memória da conversa). Só o banco, as chaves e a IA são falsos: a IA
// devolve o que devolveu no incidente de 15/12/2026, para provar que o estado decide
// antes dela.
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const state = new Map<string, Record<string, unknown>>();
  const runs: any[] = [];
  const tables: Record<string, any[]> = {
    // Dízimo é a primeira meta da lista: era ela que a resposta errada escolhia.
    goals: [
      { id: "g-dizimo", name: "Dizimo", kind: "savings", status: "active", target_amount: 1000, target_date: null, monthly_target: null },
      { id: "g-reserva", name: "Reserva", kind: "savings", status: "active", target_amount: 5000, target_date: null, monthly_target: null },
    ],
    category_spending_goals: [
      { id: "csg-alim", category_id: "cat-alim", status: "active" },
      { id: "csg-lazer", category_id: "cat-lazer", status: "active" },
    ],
    categories: [
      { id: "cat-alim", name: "Alimentação", slug: "alimentacao" },
      { id: "cat-lazer", name: "Lazer", slug: "lazer" },
    ],
  };
  function builder(table: string) {
    const rows = tables[table] ?? [];
    let inserted: any = null;
    const b: any = {
      select: () => b, eq: () => b, neq: () => b, gte: () => b, lte: () => b, gt: () => b, lt: () => b,
      in: () => b, or: () => b, order: () => b, limit: () => b, is: () => b, not: () => b, ilike: () => b,
      match: () => b, range: () => b, contains: () => b, filter: () => b, returns: () => b,
      insert: (value: any) => {
        inserted = value;
        if (table === "agent_runs") runs.push(value);
        return b;
      },
      upsert: () => b, update: () => b, delete: () => b,
      maybeSingle: async () => ({ data: inserted ? { id: `row-${runs.length}` } : rows[0] ?? null, error: null }),
      single: async () => ({ data: inserted ? { id: `row-${runs.length}` } : rows[0] ?? null, error: null }),
      then: (resolve: any, reject?: any) => Promise.resolve({ data: inserted ? null : rows, error: null }).then(resolve, reject),
    };
    return b;
  }
  const client = { from: builder, rpc: async () => ({ data: null, error: null }) };
  return { state, runs, client };
});

const flags = vi.hoisted(() => ({ on: new Set<string>() }));
const brain = vi.hoisted(() => ({ calls: [] as string[], script: null as null | ((text: string) => any) }));
const generalNextAction = vi.hoisted(() => ({ calls: 0 }));

vi.mock("../../supabase/functions/_shared/agent/core/service", () => ({ service: () => db.client }));
vi.mock("../../supabase/functions/_shared/agent/core/FeatureFlags", async (original) => ({
  ...(await original() as any),
  isEnabled: async (name: string) => flags.on.has(name),
}));
vi.mock("../../supabase/functions/_shared/agent/core/StateManager", async (original) => ({
  ...(await original() as any),
  getState: async (_sb: unknown, id: string) => db.state.get(id) ?? {},
  patchState: async (_sb: unknown, id: string, patch: Record<string, unknown>) => {
    db.state.set(id, { ...(db.state.get(id) ?? {}), ...patch });
  },
}));
vi.mock("../../supabase/functions/_shared/agent/core/SessionManager", async (original) => ({
  ...(await original() as any),
  resolveSession: async () => ({ id: "sess-1" }),
}));
vi.mock("../../supabase/functions/_shared/agent/core/ConversationHistory", async (original) => ({
  ...(await original() as any),
  loadHistory: async () => [],
}));
vi.mock("../../supabase/functions/_shared/agent/core/PendingConfirmations", async (original) => ({
  ...(await original() as any),
  findPending: async () => null,
}));
vi.mock("../../supabase/functions/_shared/agent/core/OutboundQueue", async (original) => ({
  ...(await original() as any),
  enqueueReply: async () => undefined,
}));
vi.mock("../../supabase/functions/_shared/agent/core/LearningLoop", async (original) => ({
  ...(await original() as any),
  learnFromTurn: async () => undefined,
}));
vi.mock("../../supabase/functions/_shared/agent/core/BrainUserContext", async (original) => ({
  ...(await original() as any),
  loadBrainMemory: async () => ({ context: null, facts: [] }),
}));
vi.mock("../../supabase/functions/_shared/agent/core/WriteWorkflowManager", async (original) => ({
  ...(await original() as any),
  loadWorkflow: async () => null,
}));
vi.mock("../../supabase/functions/_shared/agent/core/ProactiveExplain", async (original) => ({
  ...(await original() as any),
  loadRecentProactive: async () => null,
}));
vi.mock("../../supabase/functions/_shared/agent/core/ConversationAuthority", async (original) => ({
  ...(await original() as any),
  interpretConversationTurn: async (args: any) => {
    brain.calls.push(String(args.text));
    const contract = brain.script ? brain.script(String(args.text)) : null;
    return {
      contract,
      telemetry: { model: "ia-falsa", provider: null, llm_calls: 1, tokens_in: 0, tokens_out: 0, latency_ms: 0, ok: !!contract, error: contract ? null : "sem_roteiro" },
    };
  },
}));
vi.mock("../../supabase/functions/_shared/engine/metrics", () => ({
  computeAgentSnapshot: async () => ({
    today: "2026-12-16",
    current_month_income: 9000,
    current_month_expense: 7000,
    estimated_income_events: [],
    active_category_goals: [
      {
        goal_id: "csg-alim", category_id: "cat-alim", category_name: "Alimentação", status: "attention",
        target_amount: 1200, actual_spend: 800, remaining_amount: 400, remaining_days: 15, daily_allowance: 26.67,
        supports_daily_budget: true, elapsed_days: 16, total_days: 31, projected_final_spend: 1550,
        projected_overage: 350, projection_method: "linear", period_start: "2026-12-01", period_end: "2026-12-31",
      },
      {
        goal_id: "csg-lazer", category_id: "cat-lazer", category_name: "Lazer", status: "on_track",
        target_amount: 600, actual_spend: 200, remaining_amount: 400, remaining_days: 15, daily_allowance: 26.67,
        supports_daily_budget: true, elapsed_days: 16, total_days: 31, projected_final_spend: 390,
        projected_overage: 0, projection_method: "linear", period_start: "2026-12-01", period_end: "2026-12-31",
      },
    ],
    top_category_goal: null,
  }),
}));
vi.mock("../../supabase/functions/_shared/agent/behaviorWealth", async (original) => ({
  ...(await original() as any),
  computeNextBestAction: async () => {
    generalNextAction.calls += 1;
    return { version: "nino_behavior_wealth.v1", stage: { stage: "build_wealth" }, headline: "Aporte na meta Dizimo", plans: [] };
  },
}));
vi.mock("../../supabase/functions/_shared/agent/changeLoop", async (original) => ({
  ...(await original() as any),
  persistNextActionRecommendation: async () => null,
}));

import { handleTurnV2 } from "../../supabase/functions/_shared/agent/core/AgentCoreV2";

let seq = 0;
async function say(text: string) {
  seq += 1;
  return await handleTurnV2({
    user_id: "u-daniel",
    conversation_id: "conv-1",
    inbound_message_id: `in-${seq}`,
    channel: "app",
    text,
  } as any);
}

const contract = (over: Record<string, unknown>) => ({
  version: "conversation_turn_contract.v2", act: "answer", mode: "read", domain: "advisory",
  canonical_request: null, inherit_focus: true,
  focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
  action: null, direct_reply: null, clarification_question: null,
  resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "resolved", action: "not_applicable" },
  reference: null, financial_read: null, advisory_kind: null,
  ...over,
});

// O que a IA devolveu nas mensagens do incidente.
function incidentBrain(text: string) {
  const t = text.toLowerCase();
  if (t.includes("lazer")) {
    return contract({
      advisory_kind: "goal_strategy", canonical_request: "Qual é o próximo passo para a meta de Lazer?",
      focus: { category: null, merchant: null, goal: "Lazer", period_expression: null, period_expressions: [] },
    });
  }
  // "Alimentação" solto, ou a frase colada da oferta: a IA mandava para o próximo passo GERAL, sem meta.
  return contract({ advisory_kind: "next_best_action", canonical_request: "Qual é o próximo passo objetivo para a meta?" });
}

// Turno que termina com a oferta genérica (sem dizer qual meta), como o andamento de 22h33.
function genericOfferBrain() {
  return contract({
    mode: "converse", domain: "conversation", act: "answer", advisory_kind: null,
    direct_reply: "Sua meta está andando. Se quiser, eu transformo esse progresso em um próximo passo objetivo para a meta.",
    resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
  });
}

function dialogueState(): any {
  return (db.state.get("sess-1") as any)?.conversation?.dialogue_state ?? null;
}

beforeEach(() => {
  db.state.clear();
  db.runs.length = 0;
  flags.on = new Set();
  brain.calls = [];
  brain.script = incidentBrain;
  generalNextAction.calls = 0;
});

describe("estado estruturado da conversa — chave ligada (conversation_state_v1)", () => {
  beforeEach(() => {
    flags.on = new Set(["conversation_state_v1"]);
  });

  it("caso do incidente: oferta sem meta, 'Faça isso', o Nino pergunta qual meta, 'Alimentação' responde sobre Alimentação", async () => {
    brain.script = () => genericOfferBrain();
    const offer = await say("Como está minha meta?");
    expect(offer.reply).toMatch(/próximo passo/);
    expect(dialogueState()?.pending_offer?.action?.goal).toBeNull();

    brain.script = incidentBrain;
    const ask = await say("Faça isso");
    expect(ask.reply_kind).toBe("question");
    expect(ask.reply).toMatch(/Para qual meta/);
    expect(ask.reply).toContain("Alimentação");
    expect(ask.reply).toContain("Dizimo");
    expect(dialogueState()?.pending_question?.slot).toBe("goal");

    const answer = await say("Alimentação");
    expect(answer.reply).toMatch(/Alimenta/);
    expect(answer.reply).not.toMatch(/D[ií]zimo/);
    expect(answer.executed_calls?.map((call: any) => call.tool_name)).toEqual(["get_goal_strategy"]);
    expect(answer.reply).toMatch(/por dia em Alimentação/);
    expect(generalNextAction.calls).toBe(0);
    // A IA não foi consultada em nenhum dos dois turnos: o estado decidiu.
    expect(brain.calls).toEqual(["Como está minha meta?"]);
    expect(dialogueState()?.pending_question).toBeNull();
    expect(dialogueState()?.active_goal?.name).toBe("Alimentação");
  });

  it("oferta que já diz a meta: 'Faça isso' roda direto para essa meta, sem perguntar", async () => {
    brain.script = () => contract({
      mode: "converse", domain: "conversation", act: "answer", advisory_kind: null,
      direct_reply: "Você usou 66% do limite. Se quiser, eu calculo o próximo passo para a meta de Alimentação.",
      resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
    });
    await say("Como está a meta de alimentação?");
    expect(dialogueState()?.pending_offer?.action?.goal?.name).toBe("Alimentação");

    brain.script = incidentBrain;
    const answer = await say("Faça isso");
    expect(answer.reply_kind).not.toBe("question");
    expect(answer.reply).toMatch(/Alimenta/);
    expect(answer.reply).not.toMatch(/D[ií]zimo/);
    expect(brain.calls).toHaveLength(1);
    expect(generalNextAction.calls).toBe(0);
  });

  it("troca de meta: depois do próximo passo de Lazer, 'E para alimentação?' dá o próximo passo de Alimentação", async () => {
    const lazer = await say("Qual o próximo passo da meta de lazer?");
    expect(lazer.reply).toMatch(/Lazer/);
    expect(dialogueState()?.last_intent).toMatchObject({ kind: "goal_next_step", goal: "Lazer" });

    const alimentacao = await say("E para alimentação?");
    expect(alimentacao.reply).toMatch(/Alimenta/);
    expect(alimentacao.reply).not.toMatch(/Lazer|D[ií]zimo/);
    // Os dois pedidos dizem a meta: o estado decide sem consultar a IA.
    expect(brain.calls).toEqual([]);
    expect(dialogueState()?.last_intent).toMatchObject({ goal: "Alimentação" });
  });

  it("'essa meta' aponta para a meta ativa", async () => {
    await say("Qual o próximo passo da meta de lazer?");
    const again = await say("E qual o próximo passo dessa meta?");
    expect(again.reply).toMatch(/Lazer/);
    expect(brain.calls).toHaveLength(0);
  });

  it("rodada de 16/12 (K04): 'como tá a meta de lazer' lido como gasto em Lazer; 'o que eu faço pra cumprir essa meta' fala de Lazer, sem perguntar qual meta", async () => {
    brain.script = () => contract({
      mode: "converse", domain: "conversation", act: "new_request", advisory_kind: null, inherit_focus: false,
      focus: { category: "Lazer", merchant: null, goal: null, period_expression: null, period_expressions: [] },
      direct_reply: "A meta de Lazer está em R$ 200,00 este mês.",
      resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "resolved", action: "not_applicable" },
    });
    await say("como tá a meta de lazer");
    expect(dialogueState()?.active_goal?.name).toBe("Lazer");

    brain.script = incidentBrain;
    const next = await say("e o que eu faço pra cumprir essa meta");
    expect(next.reply_kind).not.toBe("question");
    expect(next.reply).toMatch(/Lazer/);
    expect(next.reply).not.toMatch(/Para qual meta|D[ií]zimo/);
    expect(brain.calls).toEqual(["como tá a meta de lazer"]);
  });

  it("rodada de 16/12 (M07): oferta de próximo passo para uma meta e 'me dá um próximo passo pra ela' roda a oferta", async () => {
    brain.script = () => contract({
      mode: "converse", domain: "conversation", act: "answer", advisory_kind: null,
      direct_reply: "Você usou 33% do limite. Quer que eu calcule o próximo passo para a meta de Lazer?",
      resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
    });
    await say("me fala do meu mês");
    expect(dialogueState()?.pending_offer?.action?.goal?.name).toBe("Lazer");

    brain.script = () => genericOfferBrain();
    const next = await say("me dá um próximo passo pra ela");
    expect(next.reply).toMatch(/Lazer/);
    expect(next.reply).not.toMatch(/D[ií]zimo/);
    expect(brain.calls).toHaveLength(1);
  });

  it("rodada de 16/12 (Apartamento → Mercado): próximo passo geral pedido com o nome de uma meta vira o próximo passo dessa meta", async () => {
    brain.script = () => contract({
      advisory_kind: "next_best_action", canonical_request: "Qual o próximo passo para a meta de dízimo?",
      focus: { category: null, merchant: null, goal: "dízimo", period_expression: null, period_expressions: [] },
    });
    const next = await say("o que faço pelo dizimo agora?");
    expect(next.executed_calls?.map((call: any) => call.tool_name)).toEqual(["get_goal_strategy"]);
    expect(generalNextAction.calls).toBe(0);
    expect(db.runs.at(-1)?.context_layers?.turn_trace?.notes).toContain("named_goal_next_step");
  });

  it("rodada de 16/12 (M01 com erros): pedido de próximo passo classificado como decisão vai ao próximo passo da meta", async () => {
    brain.script = () => contract({
      advisory_kind: "decision", canonical_request: "Sugestão de próximo passo objetivo para a meta de dízimo",
      focus: { category: null, merchant: null, goal: "dízimo", period_expression: null, period_expressions: [] },
    });
    const next = await say("me traga uma sugsetão de prxóimo passo pra meta de dizimo");
    expect(next.executed_calls?.map((call: any) => call.tool_name)).toEqual(["get_goal_strategy"]);
    expect(db.runs.at(-1)?.context_layers?.turn_trace?.notes).toContain("named_goal_next_step");
  });

  it("decisão de verdade ('comprar ou guardar') com meta continua sendo decisão", async () => {
    brain.script = () => contract({
      advisory_kind: "decision", canonical_request: "Devo comprar um celular ou guardar para a meta de dízimo?",
      focus: { category: null, merchant: null, goal: "dízimo", period_expression: null, period_expressions: [] },
    });
    await say("compro um celular ou guardo pra meta de dizimo?");
    expect(db.runs.at(-1)?.context_layers?.turn_trace?.notes ?? []).not.toContain("named_goal_next_step");
  });

  it("rodada de 16/12 (K05): pedido informal que diz a meta vai direto ao próximo passo dela", async () => {
    brain.script = () => genericOfferBrain();
    const next = await say("ahn, qual o próximo passo pra meta de lazer sabe");
    expect(next.reply).toMatch(/Lazer/);
    expect(next.reply).not.toMatch(/D[ií]zimo/);
    expect(brain.calls).toHaveLength(0);
    expect(db.runs.at(-1)?.model).toBe("deterministic:dialogue_state:goal_named");
  });

  it("'não' depois da oferta descarta a oferta, e um 'sim' depois não reabre nada", async () => {
    brain.script = () => genericOfferBrain();
    await say("Como está minha meta?");
    brain.script = () => contract({
      mode: "converse", domain: "conversation", act: "conversational", advisory_kind: null, inherit_focus: false,
      direct_reply: "Tudo bem.",
      resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
    });
    await say("Não");
    expect(dialogueState()?.pending_offer).toBeNull();
    const yes = await say("sim");
    expect(yes.reply).not.toMatch(/Para qual meta/);
  });

  it("nome de meta solto, sem pergunta aberta, segue o entendimento normal", async () => {
    await say("Alimentação");
    expect(brain.calls).toEqual(["Alimentação"]);
  });

  it("cada turno registra o que o estado decidiu", async () => {
    brain.script = () => genericOfferBrain();
    await say("Como está minha meta?");
    brain.script = incidentBrain;
    await say("Faça isso");
    const trace = db.runs.at(-1)?.context_layers?.semantic_execution?.dialogue_state;
    expect(trace).toMatchObject({ mode: "on", resolution: { type: "ask_goal", source: "offer_accepted" } });
    expect(db.runs.at(-1)?.model).toBe("deterministic:dialogue_state:ask_goal");
  });
});

describe("modo sombra (conversation_state_shadow_v1) e chave desligada", () => {
  it("sombra: a resposta é a de hoje, mas o registro mostra o que o estado faria", async () => {
    flags.on = new Set(["conversation_state_shadow_v1"]);
    brain.script = () => genericOfferBrain();
    await say("Como está minha meta?");
    brain.script = incidentBrain;
    const reply = await say("Faça isso");
    expect(reply.reply).not.toMatch(/Para qual meta/);
    expect(brain.calls).toHaveLength(2);
    const trace = db.runs.at(-1)?.context_layers?.semantic_execution?.dialogue_state;
    expect(trace).toMatchObject({ mode: "shadow", resolution: { type: "ask_goal" } });
  });

  it("desligada: nada é gravado no estado novo e a IA decide como antes", async () => {
    brain.script = () => genericOfferBrain();
    await say("Como está minha meta?");
    brain.script = incidentBrain;
    await say("Faça isso");
    expect(dialogueState()).toBeNull();
    expect(brain.calls).toHaveLength(2);
    expect(db.runs.at(-1)?.context_layers?.semantic_execution?.dialogue_state).toBeUndefined();
  });
});

describe("regras do estado (puras)", async () => {
  const {
    emptyDialogueState, goalAnswer, normalizeDialogueState, resolveDialogueTurn, servedNextStepGoal,
  } = await import("../../supabase/functions/_shared/agent/core/DialogueState");
  const catalog = [
    { id: "g-dizimo", name: "Dizimo", kind: "savings" as const },
    { id: "csg-alim", name: "Alimentação", kind: "spending" as const },
    { id: "csg-alim-fora", name: "Alimentação fora", kind: "spending" as const },
  ];
  const now = new Date("2026-12-16T01:00:00Z");
  const withQuestion = {
    ...emptyDialogueState(now),
    pending_question: { action: { kind: "goal_next_step" as const, goal: null }, slot: "goal" as const, options: [], asked_at: now.toISOString() },
  };

  it("lançamento esperando 'sim' tem precedência sobre qualquer item aberto", () => {
    const offer = { ...emptyDialogueState(now), pending_offer: { action: { kind: "goal_next_step" as const, goal: catalog[1] }, offered_at: now.toISOString() } };
    expect(resolveDialogueTurn({ text: "sim", state: offer, catalog, hasPendingWrite: true }).type).toBe("none");
  });

  it("oferta e pergunta vencem em 30 minutos", () => {
    const later = new Date(now.getTime() + 31 * 60_000);
    expect(normalizeDialogueState(withQuestion, later).pending_question).toBeNull();
    expect(normalizeDialogueState(withQuestion, now).pending_question).not.toBeNull();
  });

  it("nome mais específico ganha; texto longo não vira resposta de meta", () => {
    expect(goalAnswer("alimentação fora", catalog)?.id).toBe("csg-alim-fora");
    expect(goalAnswer("Alimentação", catalog)?.id).toBe("csg-alim");
    expect(goalAnswer("quanto gastei com alimentação fora de casa no mês passado inteiro", catalog)).toBeNull();
  });

  it("estratégia com várias metas não define meta respondida", () => {
    expect(servedNextStepGoal([{ tool_name: "get_goal_strategy", ok: true, result: { plans: [{ goalName: "A" }, { goalName: "B" }] } }])).toBeNull();
    expect(servedNextStepGoal([{ tool_name: "get_goal_strategy", ok: true, result: { plans: [{ goalName: "A" }] } }])).toBe("A");
    expect(servedNextStepGoal([{ tool_name: "get_next_best_action", ok: true, result: { focused_goal: "Lazer" } }])).toBe("Lazer");
  });

  it("meta do turno quando o entendimento só marcou a categoria ou só o texto diz a meta", async () => {
    const { turnGoalFallback } = await import("../../supabase/functions/_shared/agent/core/DialogueState");
    expect(turnGoalFallback({ focus_category: "alimentacao", text: "quanto gastei?", catalog })?.name).toBe("Alimentação");
    // Categoria sem meta de gasto não vira meta.
    expect(turnGoalFallback({ focus_category: "Transporte", text: "quanto gastei em transporte?", catalog })).toBeNull();
    expect(turnGoalFallback({ focus_category: null, text: "como tá a meta de dizimo", catalog })?.name).toBe("Dizimo");
    // Sem a palavra "meta", citar o nome não basta.
    expect(turnGoalFallback({ focus_category: null, text: "gastei com dizimo", catalog })).toBeNull();
  });

  it("pedido de próximo passo: nome de uma meta decide; dois nomes ou nenhum não", () => {
    const empty = emptyDialogueState(now);
    expect(resolveDialogueTurn({ text: "qual o próximo passo pra meta de dizimo", state: empty, catalog, hasPendingWrite: false }))
      .toMatchObject({ type: "execute", source: "goal_named" });
    expect(resolveDialogueTurn({ text: "próximo passo pras metas de dizimo e alimentação", state: empty, catalog, hasPendingWrite: false }).type)
      .toBe("none");
    expect(resolveDialogueTurn({ text: "qual o próximo passo?", state: empty, catalog, hasPendingWrite: false }).type).toBe("none");
  });

  it("oferta aberta sem meta: 'sim' longo que diz uma meta roda o próximo passo dela (M06, prolixo)", () => {
    const offer = { ...emptyDialogueState(now), pending_offer: { action: { kind: "goal_next_step" as const, goal: null }, offered_at: now.toISOString() } };
    const text = "Oi Nino, tudo bem? Então, queria saber uma coisa: quero sim, pra meta de dizimo Se puder me explicar direitinho eu agradeço!";
    expect(resolveDialogueTurn({ text, state: offer, catalog, hasPendingWrite: false }))
      .toMatchObject({ type: "execute", source: "offer_accepted", action: { goal: { name: "Dizimo" } } });
    // "não" na mensagem, ou duas metas, deixam para o entendimento normal.
    expect(resolveDialogueTurn({ text: "não quero, pra meta de dizimo não", state: offer, catalog, hasPendingWrite: false }).type).not.toBe("execute");
    expect(resolveDialogueTurn({ text: "quero sim, pra dizimo e alimentação", state: offer, catalog, hasPendingWrite: false }).type).not.toBe("execute");
  });

  it("oferta de próximo passo para uma meta e 'quero sim pra meta de X' com outra meta: vale a meta dita (M06, telegráfico)", () => {
    const offer = { ...emptyDialogueState(now), pending_offer: { action: { kind: "goal_next_step" as const, goal: catalog[0] }, offered_at: now.toISOString() } };
    expect(resolveDialogueTurn({ text: "quero sim pra meta de alimentação", state: offer, catalog, hasPendingWrite: false }))
      .toMatchObject({ type: "execute", action: { goal: { name: "Alimentação" } }, source: "offer_accepted" });
  });

  it("estado de outra versão é descartado", () => {
    expect(normalizeDialogueState({ version: "x", active_goal: { name: "Lazer" } }, now).active_goal).toBeNull();
  });
});

describe("meta citada pelo nome que a IA marcou como referência (goal_reference_v1)", () => {
  // Rodada sintética de 16/12: "qual o próximo passo pra eu cumprir a meta de mercado?" voltou
  // como referência a algo anterior; sem nada anterior, o Nino perguntava "qual meta?".
  const namedAsReference = () => contract({
    act: "new_request", advisory_kind: "next_best_action", inherit_focus: true,
    canonical_request: "Qual o próximo passo para a meta de lazer?",
    reference: { kind: "previous_entity", target: "goal", expression: "meta de lazer", status: "resolved" },
    resolution: { intent: "resolved", reference: "resolved", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
  });

  it("ligada: responde sobre a meta citada, sem perguntar qual meta, e o rastreio diz por quê", async () => {
    flags.on = new Set(["goal_reference_v1"]);
    brain.script = namedAsReference;
    const reply = await say("qual o próximo passo pra eu cumprir a meta de lazer?");
    expect(reply.reply_kind).not.toBe("question");
    expect(reply.reply).not.toMatch(/Quando você diz/);
    expect(reply.reply).toMatch(/Lazer/);
    expect(reply.reply).not.toMatch(/D[ií]zimo/);
    expect(db.runs.at(-1)?.route_reason).toContain("named_goal_reference");
  });

  it("rodada de 16/12 (M05): 'e a de lazer' lido como gasto da categoria, com 'meta' no pedido normalizado, lê a meta", async () => {
    flags.on = new Set(["goal_reference_v1"]);
    brain.script = () => contract({
      act: "follow_up", mode: "read", domain: "financial_read", inherit_focus: true,
      canonical_request: "Como está a meta de gastos da categoria Lazer?",
      focus: { category: "Lazer", merchant: null, goal: null, period_expression: null, period_expressions: [] },
      financial_read: { intent: "lookup", queries: [{
        metric: "expense_amount", operation: "value", group_by: [],
        filters: [{ field: "category", op: "eq", value: "Lazer" }], limit: null,
        comparison_direction: "any", comparison_baseline: "period", comparison_baseline_window: null,
        comparison_baseline_expression: null, comparison_target_expression: null,
      }] },
    });
    const reply = await say("e a de lazer");
    expect(reply.executed_calls?.map((call: any) => call.tool_name)).toEqual(["get_goals_overview"]);
    expect(reply.executed_calls?.[0]?.args).toMatchObject({ category: "Lazer" });
    expect(db.runs.at(-1)?.context_layers?.turn_trace?.notes).toContain("goal_meta_read");
  });

  it("regra pura (M05): só leitura simples de gasto, com 'meta' no pedido e categoria que é nome de UMA meta de gasto", async () => {
    const { goalReadFromMetaMention } = await import("../../supabase/functions/_shared/agent/core/DialogueState");
    const catalog = [
      { id: "g-dizimo", name: "Dizimo", kind: "savings" as const },
      { id: "csg-mercado", name: "Mercado", kind: "spending" as const },
    ];
    const read = (canonical: string, category = "Mercado", over: Record<string, unknown> = {}) => contract({
      mode: "read", domain: "financial_read", canonical_request: canonical,
      focus: { category, merchant: null, goal: null, period_expression: null, period_expressions: [] },
      financial_read: { intent: "lookup", queries: [{
        metric: "expense_amount", operation: "value", group_by: [],
        filters: [{ field: "category", op: "eq", value: category }], limit: null, ...over,
      }] },
    }) as any;
    const asGoal = goalReadFromMetaMention(read("Como está a meta de gastos da categoria Mercado?"), catalog);
    expect(asGoal?.financial_read?.queries[0].metric).toBe("goal_progress");
    expect(asGoal?.financial_read?.queries[0].filters).toEqual([{ field: "category", op: "eq", value: "Mercado" }]);
    expect(asGoal?.focus.goal).toBe("Mercado");
    // Sem "meta" no pedido, é gasto mesmo.
    expect(goalReadFromMetaMention(read("Quanto gastei com Mercado?"), catalog)).toBeNull();
    // Categoria sem meta, ou agrupada por mês, fica como está.
    expect(goalReadFromMetaMention(read("Como está a meta de Transporte?", "Transporte"), catalog)).toBeNull();
    expect(goalReadFromMetaMention(read("Meta de Mercado mês a mês", "Mercado", { group_by: ["month"] }), catalog)).toBeNull();
  });

  it("desligada: segue como antes (pede esclarecimento)", async () => {
    brain.script = namedAsReference;
    const reply = await say("qual o próximo passo pra eu cumprir a meta de lazer?");
    expect(reply.reply).toMatch(/Quando você diz “meta de lazer”/);
  });

  it("regra pura: só nome que casa com UMA meta vira foco; 'essa meta' e outros alvos ficam como estão", async () => {
    const { namedGoalReferenceContract } = await import("../../supabase/functions/_shared/agent/core/DialogueState");
    const catalog = [
      { id: "g-dizimo", name: "Dizimo", kind: "savings" as const },
      { id: "csg-alim", name: "Alimentação", kind: "spending" as const },
      { id: "csg-lazer", name: "Lazer", kind: "spending" as const },
    ];
    const withRef = (expression: string, target = "goal", kind = "previous_entity") => contract({
      reference: { kind, target, expression, status: "resolved" },
    }) as any;
    const named = namedGoalReferenceContract(withRef("a meta de alimentacao"), catalog);
    expect(named?.focus.goal).toBe("Alimentação");
    expect(named?.reference).toBeNull();
    expect(named?.resolution).toMatchObject({ reference: "not_applicable", entity: "resolved" });
    expect(namedGoalReferenceContract(withRef("essa meta"), catalog)).toBeNull();
    expect(namedGoalReferenceContract(withRef("meta de viagem"), catalog)).toBeNull();
    expect(namedGoalReferenceContract(withRef("lazer", "category"), catalog)).toBeNull();
    expect(namedGoalReferenceContract(withRef("lazer", "goal", "quoted_turn"), catalog)).toBeNull();
  });
});
