// Nino Runtime V3 — deterministic bridge into the existing execution runtime.
//
// Transitional compatibility only. TurnSpecV3 remains the single semantic
// authority. Time is grounded HERE, once, before entering the mature V2
// execution engines. `period_expression` preserves the user's source wording
// for provenance/UI only; `period_expressions` carries canonical date windows
// used by execution and fulfillment. The V2 normalizer may validate this
// contract but may not rewrite the final V3 temporal scope.

import { isActionKind } from "../core/ActionIR.ts";
import { isOwnedGoalsExpression } from "../core/OwnedGoalsExpression.ts";
import {
  normalizeConversationTurnContract,
  type BrainFocus,
  type CanonicalConversationTurnContract,
  type FinancialReadSemanticQuery,
  type TurnReference,
} from "../core/ConversationTurnContract.ts";
import type {
  FinancialQueryTaskV3,
  FinancialWriteTaskV3,
  GoalQueryTaskV3,
  PeriodExpressionV3,
  SemanticTaskV3,
  TurnSpecV3,
} from "./TurnSpecV3.ts";
import { verifySemanticInvariantsV3 } from "./SemanticInvariantsV3.ts";
import {
  buildTemporalContractV3,
  canonicalizePeriodExpressionV3,
  resolvePeriodExpressionV3,
} from "./TemporalContractV3.ts";
import { today as localToday } from "../../finance-core/ninoClock.ts";

/**
 * "Fechei dezembro com quanto no bolso?", "quanto sobrou em novembro?": saldo de um período que JÁ FECHOU.
 * O retrato de saldo só mostra hoje (em 02/01 respondia janeiro zerado), então a pergunta vira o resultado
 * do período (receitas − gastos), pelo mesmo motor de fluxo do "sobrou ou faltou no acumulado".
 * Só meses inteiros e já encerrados; "saldo em 31/12" (um dia) e o mês corrente seguem no retrato.
 */
function closedWholeMonths(task: FinancialQueryTaskV3, now: Date): boolean {
  if (!task.periods.length) return false;
  const todayIso = localToday(null, now);
  return task.periods.every((period) => {
    const r = resolvePeriodExpressionV3(period, now);
    if (!r || r.to >= todayIso || !r.from.endsWith("-01")) return false;
    const next = new Date(`${r.to}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    return next.getUTCDate() === 1;
  });
}

export type V3RuntimeBridgeResult =
  | { ok: true; contract: CanonicalConversationTurnContract; errors: [] }
  | { ok: false; contract: null; errors: string[] };

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function normalized(value: unknown): string {
  return String(value ?? "").toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
}

function canonicalPeriod(period: PeriodExpressionV3 | null | undefined, now: Date): string | null {
  const canonical = canonicalizePeriodExpressionV3(period, now);
  return canonical?.value ?? null;
}

/**
 * "isso é muito comparado com o mês passado?" names only the baseline. The
 * evaluated window is then the task's own explicit period, or — when the
 * baseline is the previous calendar month — the current month to date. Any
 * other one-sided comparison stays unrepresentable and is rejected.
 */
function comparisonTargetPeriod(task: FinancialQueryTaskV3, now: Date): string | null {
  const explicit = canonicalPeriod(task.comparison?.target, now);
  if (explicit || task.operation !== "compare" || task.comparison?.baseline.kind !== "period") return explicit;
  const baseline = canonicalPeriod(task.comparison.baseline.period, now);
  if (!baseline) return null;
  const fromTask = task.periods.map((period) => canonicalPeriod(period, now)).find((value) => value && value !== baseline);
  if (fromTask) return fromTask;
  const previousMonth = canonicalPeriod({ value: "mês passado", source: "current_turn", source_span: "mês passado" } as PeriodExpressionV3, now);
  return baseline === previousMonth
    ? canonicalPeriod({ value: "este mês", source: "current_turn", source_span: "este mês" } as PeriodExpressionV3, now)
    : null;
}

/** Canonical windows only. These are authoritative for execution. */
function periodExpressions(tasks: SemanticTaskV3[], now: Date): string[] {
  const values: string[] = [];
  for (const task of tasks) {
    if (task.kind === "financial_query") {
      for (const period of task.periods) {
        const canonical = canonicalPeriod(period, now);
        if (canonical) values.push(canonical);
      }
      // "Gráfico mês a mês" sem período: série mensal precisa de uma janela, não de um mês só.
      if (!task.periods.length && task.operation === "trend" && task.group_by[0] === "month") values.push("últimos 6 meses");
      if (!task.periods.length && task.operation === "trend" && task.group_by[0] === "quarter") values.push("últimos 12 meses");
      if (task.comparison?.baseline.kind === "period") {
        const canonical = canonicalPeriod(task.comparison.baseline.period, now);
        if (canonical) values.push(canonical);
      }
      const target = comparisonTargetPeriod(task, now);
      if (target) values.push(target);
    }
    if (task.kind === "advisory") {
      for (const period of task.periods) {
        const canonical = canonicalPeriod(period, now);
        if (canonical) values.push(canonical);
      }
    }
  }
  return unique(values.map((value) => value.trim()).filter(Boolean));
}

/** Original semantic expressions only for provenance/presentation. */
function sourcePeriodExpressions(tasks: SemanticTaskV3[]): string[] {
  const values: string[] = [];
  for (const task of tasks) {
    if (task.kind === "financial_query") {
      values.push(...task.periods.map((period) => period.value));
      if (task.comparison?.baseline.kind === "period" && task.comparison.baseline.period) {
        values.push(task.comparison.baseline.period.value);
      }
      if (task.comparison?.target) values.push(task.comparison.target.value);
    }
    if (task.kind === "advisory") values.push(...task.periods.map((period) => period.value));
  }
  return unique(values.map((value) => String(value ?? "").trim()).filter(Boolean));
}

function runtimeReference(turn: TurnSpecV3): TurnReference | null {
  if (!turn.references.length) return null;
  if (turn.references.length !== 1) return null;
  const ref = turn.references[0];
  return {
    kind: ref.kind === "entity_reference" ? "previous_entity" : "previous_result_set",
    target: ref.target,
    expression: ref.expression,
    status: "resolved",
  };
}

/**
 * A reading that asks for ONE number while also grouping it ("em quais
 * categorias eu gastei esse valor?" read as value + group_by=category) has a
 * single coherent meaning: split that amount by the dimension. Monthly grouping
 * is a series. Repairing the shape here keeps the user's meaning executable
 * instead of failing the turn on a structural technicality.
 */
export function coherentOperation(operation: string, groupBy: readonly string[]): string {
  const temporal = ["month", "day", "week", "quarter"].some((grain) => groupBy.includes(grain));
  if (temporal && ["value", "sum", "breakdown", "rank"].includes(operation)) return "trend";
  if ((operation === "value" || operation === "sum") && groupBy.length > 0) return "breakdown";
  return operation;
}

/**
 * Leituras que o intérprete monta com uma métrica que não aceita aquele recorte, mas cujo sentido é claro.
 * Antes o turno falhava com "ainda não consigo" (rodadas de 29 e 30/12/2026):
 *  - "quanto ainda consigo gastar com Alimentação até o fim do mês" = spendable_amount + categoria. O que sobra
 *    do mês não tem recorte por categoria; o limite de gasto de UMA categoria é a meta de gasto dela
 *    (goal_progress + categoria), a mesma leitura de "quanto ainda posso gastar de lazer na meta".
 *  - "como estou esse mês comparado com o mesmo período do mês anterior" = financial_health + compare. O veredito
 *    de saúde não compara períodos; a comparação do mês é a do gasto (expense_amount + compare).
 *    Outras operações de saúde (tendência, explicação) são o próprio veredito (value).
 */
export function executableFinancialShape(task: Pick<FinancialQueryTaskV3, "metric" | "operation" | "filters" | "group_by">): {
  metric: FinancialQueryTaskV3["metric"];
  operation: FinancialQueryTaskV3["operation"];
  filters: FinancialQueryTaskV3["filters"];
} {
  const onlyOneCategory = task.filters.length === 1 && task.filters[0].field === "category" && !task.group_by.length;
  if (task.metric === "spendable_amount" && onlyOneCategory) {
    // Categoria dita AGORA ("quanto consigo gastar com Alimentação") = limite da categoria. Categoria herdada da
    // pergunta anterior ("gasto em Educação em novembro" → "e quanto ainda posso gastar até o fim do mês?")
    // não é recorte do que sobra do mês: vale o mês inteiro (rodada de 31/12/2026).
    if (task.filters[0].entity?.source === "current_turn") return { metric: "goal_progress" as FinancialQueryTaskV3["metric"], operation: "value", filters: task.filters };
    return { metric: "spendable_amount", operation: task.operation, filters: [] };
  }
  if (task.metric === "financial_health" && task.operation === "compare") return { metric: "expense_amount", operation: "compare", filters: task.filters };
  if (task.metric === "financial_health" && task.operation !== "value") return { metric: "financial_health", operation: "value", filters: task.filters };
  return { metric: task.metric, operation: task.operation, filters: task.filters };
}

function financialQuery(rawTask: FinancialQueryTaskV3, now: Date): FinancialReadSemanticQuery | null {
  const task = { ...rawTask, ...executableFinancialShape(rawTask) } as FinancialQueryTaskV3;
  const comparison = task.comparison;
  const baselineExpression = comparison?.baseline.kind === "period"
    ? canonicalPeriod(comparison.baseline.period, now)
    : null;
  const targetExpression = comparisonTargetPeriod(task, now);
  // Conta sobre períodos: cada período vira UM total (sem série nem quebra temporal); a conta é do código.
  const combine = task.combine && task.operation !== "compare" ? task.combine : null;
  const groupBy = combine ? task.group_by.filter((d) => !["month", "day", "week", "quarter"].includes(d)) : [...task.group_by];
  const flowMetric = task.metric === "expense_amount" || task.metric === "income_amount";
  const operation = combine && flowMetric && !groupBy.length && ["value", "sum", "trend", "breakdown", "rank"].includes(task.operation)
    ? "sum"
    : coherentOperation(task.operation, groupBy);
  return {
    metric: task.metric,
    operation: operation as FinancialQueryTaskV3["operation"],
    group_by: groupBy,
    ...(combine ? { combine } : {}),
    filters: task.filters.map((filter) => ({
      field: filter.field as "category" | "merchant" | "card" | "account" | "payment_method",
      op: "eq" as const,
      value: filter.entity.value,
    })),
    limit: task.limit,
    comparison_direction: comparison?.direction ?? "any",
    comparison_baseline: comparison?.baseline.kind ?? "period",
    comparison_baseline_window: comparison?.baseline.kind === "mean_previous_complete_months"
      ? comparison.baseline.months
      : null,
    comparison_baseline_expression: baselineExpression,
    comparison_target_expression: targetExpression,
  };
}

function goalQuery(task: GoalQueryTaskV3): FinancialReadSemanticQuery | null {
  if (task.operation === "projection") return null;
  // "Como está minha meta de alimentação?": o nome citado NO TURNO delimita a
  // resposta. Antes ele era descartado (`filters: []`) e toda pergunta sobre uma
  // meta específica virava a visão geral de todas. O nome pode ser de uma
  // categoria, de uma meta de guardar ou de uma meta conjunta: a ferramenta
  // resolve entre os três e confirma o escopo aplicado.
  // "minha meta" não é nome: sem filtro, a ferramenta mostra as metas da pessoa.
  const rawName = task.operation === "progress" ? String(task.goal?.value ?? "").trim() : "";
  const named = isOwnedGoalsExpression(rawName) ? "" : rawName;
  return {
    metric: "goal_progress",
    operation: "value",
    group_by: [],
    filters: named ? [{ field: "category", op: "eq", value: named }] : [],
    limit: null,
    comparison_direction: "any",
    comparison_baseline: "period",
    comparison_baseline_window: null,
    comparison_baseline_expression: null,
    comparison_target_expression: null,
  };
}

function explicitFocus(tasks: SemanticTaskV3[]) {
  let category: string | null = null;
  let merchant: string | null = null;
  let goal: string | null = null;
  for (const task of tasks) {
    if (task.kind === "financial_query") {
      const filters = executableFinancialShape(task).filters;
      category ??= filters.find((filter) => filter.field === "category")?.entity.value ?? null;
      merchant ??= filters.find((filter) => filter.field === "merchant")?.entity.value ?? null;
    }
    if (task.kind === "goal_query" && !isOwnedGoalsExpression(task.goal?.value)) goal ??= task.goal?.value ?? null;
  }
  return { category, merchant, goal };
}

/**
 * V2 normalization is retained as structural validation only. It historically
 * merged/reordered period_expression + period_expressions; after validation we
 * restore the V3 temporal focus exactly so no downstream compatibility layer
 * can acquire semantic authority by rewriting it.
 */
function preserveV3TemporalFocus(
  contract: CanonicalConversationTurnContract | null,
  temporalFocus: BrainFocus,
): CanonicalConversationTurnContract | null {
  return contract ? { ...contract, focus: temporalFocus } : null;
}

function compileAtomicGoalCreate(tasks: SemanticTaskV3[]): FinancialWriteTaskV3 | null {
  if (tasks.length !== 2 || tasks.some((task) => task.kind !== "financial_write")) return null;
  const writes = tasks as FinancialWriteTaskV3[];
  const create = writes.find((task) => task.action === "goal.create");
  const contribute = writes.find((task) => task.action === "goal.contribute");
  if (!create || !contribute) return null;

  const goalName = String(create.slots.name ?? "").trim();
  const targetAmount = String(create.slots.target_amount ?? create.slots.amount ?? "").trim();
  const contributionAmount = String(contribute.slots.amount ?? "").trim();
  if (!goalName || !targetAmount || !contributionAmount) return null;

  const referencedGoal = String(contribute.slots.goal ?? "").trim();
  if (referencedGoal && normalized(referencedGoal) !== normalized(goalName)) return null;

  const allowedContributionSlots = new Set(["goal", "amount", "date", "occurred_at"]);
  if (Object.keys(contribute.slots).some((key) => !allowedContributionSlots.has(key))) return null;

  return {
    kind: "financial_write",
    family: "financial.write",
    action: "goal.create",
    slots: {
      ...create.slots,
      initial_contribution: contributionAmount,
      ...(contribute.slots.date || contribute.slots.occurred_at
        ? { contribution_date: contribute.slots.date ?? contribute.slots.occurred_at }
        : {}),
    },
  };
}

export type V3RuntimeBridgeOptions = {
  /**
   * Extended advisory surface (scenario, decision, goal projection). When
   * false, new advisory operations degrade to the closest legacy engine so a
   * schema-widened interpreter never breaks users outside the rollout.
   */
  extended?: boolean;
};

const LEGACY_ADVISORY_FALLBACK: Record<string, string> = {
  scenario: "financial_plan",
  decision: "next_best_action",
  period_review: "current_insight",
  spending_goal_plan: "financial_plan",
};

/** Grão do primeiro período do balanço, lido do spec fechado (TimeSpec), nunca do texto. */
function periodGrainOf(task: SemanticTaskV3): "day" | "week" | "month" | null {
  if (task.kind !== "advisory") return null;
  const kind = String((task.periods?.[0] as any)?.spec?.kind ?? "");
  if (kind === "week") return "week";
  if (kind === "calendar_month" || kind === "named_month") return "month";
  if (kind === "today" || kind === "yesterday") return "day";
  return null;
}

function advisoryParamsOf(task: SemanticTaskV3): Record<string, unknown> | null {
  if (task.kind !== "advisory") return null;
  const params: Record<string, unknown> = {};
  if (task.scenario) params.scenario = task.scenario;
  if (task.options?.length) params.options = task.options;
  return Object.keys(params).length ? params : null;
}

/**
 * The dialogue act is the semantic signal; `inherit_topic` is a redundant flag
 * models sometimes leave inconsistent (e.g. follow_up + false). Deriving it
 * from the act keeps a coherent reading executable instead of rejecting it.
 */
function coherentInheritFocus(turn: TurnSpecV3): boolean {
  const act = String(turn.act);
  if (act === "follow_up" || act === "answer" || act === "repair") return true;
  if (act === "topic_switch") return false;
  return Boolean(turn.inherit_topic);
}

/**
 * Data-free body for a conversation turn whose model-written reply asserted a
 * personal financial fact without evidence. The composer writes the voice from
 * history; this is only delivered if composition is unavailable.
 */
export const V3_DATA_FREE_CONVERSATION_REPLY = "Tô por aqui com você. Se quiser, é só me pedir para olhar algum número.";

export function bridgeTurnSpecV3ToRuntime(
  turn: TurnSpecV3,
  now: Date = new Date(),
  options: V3RuntimeBridgeOptions = {},
): V3RuntimeBridgeResult {
  const invariant = verifySemanticInvariantsV3(turn);
  if (!invariant.ok) return { ok: false, contract: null, errors: invariant.violations };
  if (turn.references.length > 1) {
    return { ok: false, contract: null, errors: ["multiple_references_not_executable"] };
  }

  const temporal = buildTemporalContractV3(turn, now);
  if (!temporal.ok) return { ok: false, contract: null, errors: temporal.errors };

  const reference = runtimeReference(turn);

  if (turn.kind === "conversation") {
    const conversationContract = (directReply: string) => normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2",
      act: turn.act,
      mode: "converse",
      domain: "conversation",
      canonical_request: turn.canonical_request || null,
      inherit_focus: coherentInheritFocus(turn),
      focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
      action: null,
      direct_reply: directReply,
      clarification_question: null,
      resolution: { intent: "resolved", reference: reference ? "resolved" : "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
      reference,
      financial_read: null,
      advisory_kind: null,
    });
    // A reply that asserts an unevidenced personal number is dropped, not the
    // conversation: the turn stays conversational with a data-free body.
    const contract = conversationContract(turn.direct_reply) ?? conversationContract(V3_DATA_FREE_CONVERSATION_REPLY);
    return contract ? { ok: true, contract, errors: [] } : { ok: false, contract: null, errors: ["conversation_bridge_rejected"] };
  }

  if (turn.kind === "clarification") {
    const contract = normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2",
      act: turn.act,
      mode: "clarify",
      domain: "conversation",
      canonical_request: turn.canonical_request || null,
      inherit_focus: coherentInheritFocus(turn),
      focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
      action: null,
      direct_reply: null,
      clarification_question: turn.question,
      resolution: { intent: "ambiguous", reference: reference ? "resolved" : "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
      reference,
      financial_read: null,
      advisory_kind: null,
    });
    return contract ? { ok: true, contract, errors: [] } : { ok: false, contract: null, errors: ["clarification_bridge_rejected"] };
  }

  const families = unique(turn.tasks.map((task) => task.family));
  const periods = periodExpressions(turn.tasks, now);
  const sourcePeriods = sourcePeriodExpressions(turn.tasks);
  const focus = explicitFocus(turn.tasks);
  const temporalFocus: BrainFocus = {
    ...focus,
    period_expression: sourcePeriods[0] ?? null,
    period_expressions: periods,
  };

  if (families.length === 1 && families[0] === "financial.write") {
    const compiledGoal = compileAtomicGoalCreate(turn.tasks);
    const task = compiledGoal ?? (
      turn.tasks.length === 1 && turn.tasks[0].kind === "financial_write"
        ? turn.tasks[0]
        : null
    );
    if (!task || !isActionKind(task.action)) {
      return { ok: false, contract: null, errors: ["write_shape_not_executable"] };
    }
    const contract = preserveV3TemporalFocus(normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2",
      act: turn.act,
      mode: "write",
      domain: "financial_write",
      canonical_request: turn.canonical_request,
      inherit_focus: coherentInheritFocus(turn),
      focus: temporalFocus,
      action: { action: task.action, slots: task.slots },
      direct_reply: null,
      clarification_question: null,
      resolution: { intent: "resolved", reference: reference ? "resolved" : "not_applicable", time: periods.length ? "resolved" : "not_applicable", entity: focus.category || focus.merchant || focus.goal ? "resolved" : "not_applicable", action: "resolved" },
      reference,
      financial_read: null,
      advisory_kind: null,
    }), temporalFocus);
    return contract ? { ok: true, contract, errors: [] } : { ok: false, contract: null, errors: ["write_bridge_rejected"] };
  }

  if (families.length === 1 && families[0] === "advisory") {
    if (turn.tasks.length !== 1 || turn.tasks[0].kind !== "advisory") {
      return { ok: false, contract: null, errors: ["advisory_shape_not_executable"] };
    }
    const task = turn.tasks[0];
    const advisoryKind = options.extended
      ? task.operation
      : (LEGACY_ADVISORY_FALLBACK[task.operation] ?? task.operation);
    const contract = preserveV3TemporalFocus(normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2",
      act: turn.act,
      mode: "read",
      domain: "advisory",
      canonical_request: turn.canonical_request,
      inherit_focus: coherentInheritFocus(turn),
      focus: temporalFocus,
      action: null,
      direct_reply: null,
      clarification_question: null,
      resolution: { intent: "resolved", reference: reference ? "resolved" : "not_applicable", time: periods.length ? "resolved" : "not_applicable", entity: "not_applicable", action: "not_applicable" },
      reference,
      financial_read: null,
      advisory_kind: advisoryKind,
      advisory_params: (() => {
        const base = options.extended ? advisoryParamsOf(task) : null;
        const grain = advisoryKind === "period_review" ? periodGrainOf(task) : null;
        return grain ? { ...(base ?? {}), period_grain: grain } : base;
      })(),
    }), temporalFocus);
    return contract ? { ok: true, contract, errors: [] } : { ok: false, contract: null, errors: ["advisory_bridge_rejected"] };
  }

  if (families.every((family) => family === "financial.query" || family === "goals")) {
    if (turn.tasks.length > 4) return { ok: false, contract: null, errors: ["too_many_runtime_queries"] };
    const queries: FinancialReadSemanticQuery[] = [];
    for (const task of turn.tasks) {
      // "Sobrou ou faltou no acumulado": receitas e gastos do MESMO período, pelo motor de fluxo; o código subtrai.
      // O retrato de saldo mostra só o mês corrente e não responde por um período passado.
      if (task.kind === "financial_query" && task.metric === "balance"
        && (task.combine === "sum" || (["value", "sum"].includes(task.operation) && closedWholeMonths(task, now)))
        && !task.filters.length && !task.group_by.length && task.operation !== "compare") {
        for (const metric of ["income_amount", "expense_amount"] as const) {
          const flow = financialQuery({ ...task, metric, operation: "sum", combine: null }, now);
          if (!flow) return { ok: false, contract: null, errors: ["task_not_executable:financial_query"] };
          queries.push({ ...flow, combine: "net" });
        }
        continue;
      }
      const query = task.kind === "financial_query"
        ? financialQuery(task, now)
        : task.kind === "goal_query"
          ? goalQuery(task)
          : null;
      if (!query) return { ok: false, contract: null, errors: [`task_not_executable:${task.kind}`] };
      queries.push(query);
    }
    const contract = preserveV3TemporalFocus(normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2",
      act: turn.act,
      mode: "read",
      domain: "financial_read",
      canonical_request: turn.canonical_request,
      inherit_focus: coherentInheritFocus(turn),
      focus: temporalFocus,
      action: null,
      direct_reply: null,
      clarification_question: null,
      resolution: { intent: "resolved", reference: reference ? "resolved" : "not_applicable", time: periods.length ? "resolved" : "not_applicable", entity: focus.category || focus.merchant || focus.goal ? "resolved" : "not_applicable", action: "not_applicable" },
      reference,
      financial_read: { intent: queries.some((query) => ["compare", "trend", "explain"].includes(query.operation)) ? "analyze" : "lookup", queries },
      advisory_kind: null,
    }), temporalFocus);
    return contract ? { ok: true, contract, errors: [] } : { ok: false, contract: null, errors: ["financial_bridge_rejected"] };
  }

  return { ok: false, contract: null, errors: [`mixed_capability_families_not_executable:${families.join("+")}`] };
}

export type V3RuntimePlanResult =
  | { ok: true; contracts: [CanonicalConversationTurnContract, ...CanonicalConversationTurnContract[]]; errors: [] }
  | { ok: false; contracts: []; errors: string[] };

const MAX_PLAN_CONTRACTS = 4;

function goalProjectionContract(
  turn: TurnSpecV3,
  task: GoalQueryTaskV3,
  reference: TurnReference | null,
): CanonicalConversationTurnContract | null {
  const goal = task.goal?.value ?? null;
  return normalizeConversationTurnContract({
    version: "conversation_turn_contract.v2",
    act: turn.act,
    mode: "read",
    domain: "advisory",
    canonical_request: turn.canonical_request,
    inherit_focus: coherentInheritFocus(turn),
    focus: { category: null, merchant: null, goal, period_expression: null, period_expressions: [] },
    action: null,
    direct_reply: null,
    clarification_question: null,
    resolution: {
      intent: "resolved",
      reference: reference ? "resolved" : "not_applicable",
      time: "not_applicable",
      entity: goal ? "resolved" : "not_applicable",
      action: "not_applicable",
    },
    reference,
    financial_read: null,
    advisory_kind: "goal_projection",
    advisory_params: goal ? { goal } : null,
  });
}

/**
 * Compound turns: one canonical interpretation can carry tasks of different
 * families ("quanto gastei com lazer e o que você sugere?"). Meaning is not
 * re-derived here — the TurnSpec is only partitioned into executable groups,
 * each bridged by the same deterministic rules as a single-family turn.
 * Execution order: mutation draft first (it needs confirmation), then facts,
 * then goal projections, then advice built on top of the facts.
 */
export function bridgeTurnSpecV3ToRuntimePlan(turn: TurnSpecV3, now: Date = new Date()): V3RuntimePlanResult {
  if (turn.kind !== "task") {
    const single = bridgeTurnSpecV3ToRuntime(turn, now, { extended: true });
    return single.ok
      ? { ok: true, contracts: [single.contract], errors: [] }
      : { ok: false, contracts: [], errors: single.errors };
  }
  const invariant = verifySemanticInvariantsV3(turn);
  if (!invariant.ok) return { ok: false, contracts: [], errors: invariant.violations };
  if (turn.references.length > 1) return { ok: false, contracts: [], errors: ["multiple_references_not_executable"] };

  const writes = turn.tasks.filter((task) => task.kind === "financial_write");
  const reads = turn.tasks.filter((task) =>
    task.kind === "financial_query" || (task.kind === "goal_query" && task.operation !== "projection")
  );
  const projections = turn.tasks.filter((task): task is GoalQueryTaskV3 =>
    task.kind === "goal_query" && task.operation === "projection"
  );
  const advisories = turn.tasks.filter((task) => task.kind === "advisory");

  const groups: SemanticTaskV3[][] = [];
  if (writes.length) groups.push(writes);
  if (reads.length) groups.push(reads);
  const singleGroup = groups.length + projections.length + advisories.length === 1;
  if (singleGroup && !projections.length) {
    const single = bridgeTurnSpecV3ToRuntime(turn, now, { extended: true });
    return single.ok
      ? { ok: true, contracts: [single.contract], errors: [] }
      : { ok: false, contracts: [], errors: single.errors };
  }

  const reference = runtimeReference(turn);
  const contracts: CanonicalConversationTurnContract[] = [];
  const errors: string[] = [];
  const bridgeSubset = (tasks: SemanticTaskV3[]) => {
    const sub = { ...turn, tasks: tasks as [SemanticTaskV3, ...SemanticTaskV3[]] } as TurnSpecV3;
    const bridged = bridgeTurnSpecV3ToRuntime(sub, now, { extended: true });
    if (bridged.ok) contracts.push(bridged.contract);
    else errors.push(...bridged.errors);
  };
  for (const group of groups) bridgeSubset(group);
  for (const projection of projections) {
    const contract = goalProjectionContract(turn, projection, reference);
    if (contract) contracts.push(contract);
    else errors.push("goal_projection_bridge_rejected");
  }
  for (const advisory of advisories) bridgeSubset([advisory]);

  if (errors.length) return { ok: false, contracts: [], errors: unique(errors) };
  if (!contracts.length) return { ok: false, contracts: [], errors: ["empty_plan"] };
  if (contracts.length > MAX_PLAN_CONTRACTS) return { ok: false, contracts: [], errors: ["too_many_plan_steps"] };
  return {
    ok: true,
    contracts: contracts as [CanonicalConversationTurnContract, ...CanonicalConversationTurnContract[]],
    errors: [],
  };
}
