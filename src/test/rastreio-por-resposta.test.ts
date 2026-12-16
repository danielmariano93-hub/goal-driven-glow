/* eslint-disable @typescript-eslint/no-explicit-any -- banco e interpretador falsos */
// nino_turn_trace.v1 — rastreio de cada resposta no agent_runs.
// Turnos passam por handleTurnV2 de verdade; só o banco, as chaves e a IA são falsos.
// O banco falso guarda cada linha gravada em agent_runs para conferir o rastreio.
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

import {
  contractSnapshot, intentLabel, textFingerprint, toolMs, turnTraceColumns, TURN_TRACE_VERSION,
} from "../../supabase/functions/_shared/agent/core/TurnTrace";
import { semanticInterpreterV3PromptInfo } from "../../supabase/functions/_shared/agent/v3/SemanticInterpreterV3";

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

const lastRun = () => db.runs[db.runs.length - 1];

beforeEach(() => {
  db.state.clear();
  db.runs.length = 0;
  flags.on = new Set(["v3_first_authority_v1"]);
  brain.calls = [];
  brain.script = null;
  generalNextAction.calls = 0;
});

describe("rastreio de cada resposta (nino_turn_trace.v1)", () => {
  it("grava o que a IA entendeu, o que foi respondido, o caminho e a versão da instrução", async () => {
    brain.script = () => contract({
      advisory_kind: "goal_strategy", canonical_request: "Qual é o próximo passo para a meta de Lazer?",
      focus: { category: null, merchant: null, goal: "Lazer", period_expression: null, period_expressions: [] },
    });
    await say("Qual o próximo passo para a meta de lazer?");
    const run = lastRun();
    expect(run.intent_requested).toBe("read:advisory:goal_strategy");
    expect(run.intent_served).toMatch(/^(question:)?read:advisory:/);
    expect(run.route_reason).toBe("interpreter:ia-falsa");
    expect(run.system_prompt_chars).toBe(semanticInterpreterV3PromptInfo().chars);
    expect(run.system_prompt_chars).toBeGreaterThan(1000);
    const trace = run.context_layers.turn_trace;
    expect(trace.version).toBe(TURN_TRACE_VERSION);
    expect(trace.interpreter_called).toBe(true);
    expect(trace.prompt_fingerprint).toBe(semanticInterpreterV3PromptInfo().fingerprint);
    expect(trace.requested.focus.goal).toBe("Lazer");
    expect(trace.requested.canonical).toBe("Qual é o próximo passo para a meta de Lazer?");
    expect(trace.served.advisory_kind).toBeTruthy();
    // O tempo da ferramenta (get_goal_strategy) agora chega ao registro; antes a coluna ficava vazia.
    expect(typeof run.tool_ms).toBe("number");
  });

  it("quando a IA não devolve contrato, o rastreio diz isso e a resposta é a pergunta de reformular", async () => {
    brain.script = null;
    await say("abacaxi azul");
    const run = lastRun();
    expect(run.intent_requested).toBeNull();
    expect(run.route_reason).toBe("interpreter:ia-falsa|no_contract");
    expect(run.intent_served).toMatch(/^question:/);
    expect(run.system_prompt_chars).toBe(semanticInterpreterV3PromptInfo().chars);
    expect(run.context_layers.turn_trace.requested).toBeNull();
  });

  it("quando a referência não se resolve, o rastreio diz que o Nino pediu esclarecimento por isso", async () => {
    brain.script = () => contract({
      mode: "read", domain: "spending", advisory_kind: null,
      canonical_request: "E nessa categoria?",
      reference: { kind: "previous_entity", target: "category", ordinal: null, label: null },
      resolution: { intent: "resolved", reference: "resolved", time: "not_applicable", entity: "resolved", action: "not_applicable" },
    });
    await say("E nessa?");
    const run = lastRun();
    expect(run.route_reason).toBe("interpreter:ia-falsa|grounding_clarify");
    expect(run.intent_served).toMatch(/^question:/);
    expect(run.context_layers.turn_trace.requested.reference).toMatchObject({ kind: "previous_entity" });
  });
});

describe("rastreio com o estado da conversa ligado", () => {
  it("quando o estado decide antes da IA, o rastreio mostra o caminho do estado e não grava instrução da IA", async () => {
    flags.on = new Set(["v3_first_authority_v1", "conversation_state_v1"]);
    brain.script = () => contract({
      mode: "converse", domain: "conversation", act: "answer", advisory_kind: null,
      direct_reply: "Você usou 66% do limite. Se quiser, eu calculo o próximo passo para a meta de Alimentação.",
      resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
    });
    await say("Como está a meta de alimentação?");
    expect(lastRun().route_reason).toBe("interpreter:ia-falsa");
    const callsBefore = brain.calls.length;
    await say("Faça isso");
    const run = lastRun();
    expect(brain.calls.length).toBe(callsBefore);
    expect(run.route_reason).toMatch(/^deterministic:dialogue_state:/);
    expect(run.intent_requested).toBe("read:advisory:goal_strategy");
    expect(run.context_layers.turn_trace.requested.focus.goal).toBe("Alimentação");
    expect(run.context_layers.turn_trace.interpreter_called).toBe(false);
    expect(run.system_prompt_chars).toBeNull();
  });
});

describe("regras puras do rastreio", () => {
  it("rótulo de intenção usa modo, domínio e tipo; leitura financeira usa operação/métrica", () => {
    expect(intentLabel(null)).toBeNull();
    expect(intentLabel({ mode: "read", domain: "advisory", advisory_kind: "next_best_action" })).toBe("read:advisory:next_best_action");
    expect(intentLabel({
      mode: "read", domain: "spending",
      financial_read: { queries: [{ operation: "aggregate", metric: "expense_total" }] },
    })).toBe("read:spending:aggregate/expense_total");
    expect(intentLabel({ mode: "converse", domain: "conversation", act: "answer" })).toBe("converse:conversation:answer");
  });

  it("impressão digital é estável e muda quando o texto muda", () => {
    expect(textFingerprint("abc")).toBe(textFingerprint("abc"));
    expect(textFingerprint("abc")).not.toBe(textFingerprint("abd"));
    expect(textFingerprint("abc")).toMatch(/^[0-9a-f]{8}$/);
  });

  it("tempo das ferramentas soma só o que foi informado", () => {
    expect(toolMs([])).toBeNull();
    expect(toolMs([{ duration_ms: undefined }])).toBeNull();
    expect(toolMs([{ duration_ms: 12.4 }, { duration_ms: 30 }, {}])).toBe(42);
  });

  it("retrato do contrato corta o pedido em 300 caracteres e não leva o texto da resposta", () => {
    const snap = contractSnapshot({
      mode: "converse", domain: "conversation", act: "answer",
      canonical_request: "x".repeat(500),
      direct_reply: "texto longo da resposta",
    } as any)!;
    expect(String(snap.canonical).length).toBe(300);
    expect(JSON.stringify(snap)).not.toContain("texto longo da resposta");
  });

  it("sem rastreio (caminho determinístico) usa o modelo como caminho e não grava instrução", () => {
    const out = turnTraceColumns({
      trace: null,
      served: { mode: "write", domain: "transactions", act: "act" },
      reply_kind: "info", model: "deterministic:dialogue_state:ask_goal", path: "deterministic_tool",
      tool_calls: [{ duration_ms: 5 }], prompt: { chars: 10, fingerprint: "00000000" },
    });
    expect(out.columns).toMatchObject({
      intent_requested: null, intent_served: "write:transactions:act",
      route_reason: "deterministic:dialogue_state:ask_goal", tool_ms: 5, system_prompt_chars: null,
    });
    expect(out.context.prompt_fingerprint).toBeNull();
  });
});
