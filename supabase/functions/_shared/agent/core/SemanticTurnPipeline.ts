// SemanticTurnPipeline (`nino_semantic_ir.v3`)
//
// ORQUESTRADOR de ponta a ponta do READ financeiro semântico. Existe como módulo
// próprio (e não inline no AgentCore) porque o fluxo precisa ser testável sem
// banco, sem LLM e sem Deno: todas as dependências entram injetadas.
//
// Ordem OBRIGATÓRIA do turno:
//   Topic State → Pending Clarification → Fast Path/Compiler → IR v2 →
//   Validator → SemanticStatus → Clarification | Executor → Engines →
//   Claims → Completeness → InvestigationLoop → Claims finais →
//   Completeness final → Resposta determinística → GroundingGateV3
//
// Regras que este módulo NÃO negocia:
// - `executable` executa nos motores canônicos; o ActionPlanner não escolhe tool.
// - `clarification_required` pergunta com opções REAIS do usuário e guarda o IR
//   original para retomar sem recompilar a pergunta.
// - `unsupported` devolve falha honesta; nunca cai em resposta aproximada.
// - Somente `compiler_failed` devolve autoridade ao roteador legado.
import {
  MAX_IR_QUERIES, normalizeToV2,
  type DialogueActLabel, type FinancialQueryIR, type FinancialQueryIRv2,
} from "./FinancialQueryIR.ts";
import { validateFinancialPlan, type PlanValidation } from "./FinancialPlanValidator.ts";
import { deriveSemanticStatus, type SemanticStatus } from "./SemanticStatus.ts";
import { fastPathIR } from "./SemanticRouting.ts";
import { buildEvidenceClaims, type EvidenceClaimSet } from "./EvidenceClaims.ts";
import { checkCompleteness, type CompletenessResult } from "./CompletenessGate.ts";
import { groundReply, type GroundingResult } from "./GroundingGateV3.ts";
import { buildClarification, normalizeSlot } from "./ClarificationResponse.ts";
import { semanticBlockText } from "./SemanticAnswerFormatter.ts";
import { today as localToday } from "../../finance-core/ninoClock.ts";
import { executeSemanticPlan, type SemanticEngineRunner, type SemanticExecutionResult } from "./SemanticQueryExecutor.ts";
import { MAX_REPLANS, runSemanticInvestigation } from "./SemanticInvestigationLoop.ts";
import {
  clearPendingClarification, normalizeTopicState, pendingClarificationOf, resolvePendingSlot,
  resolveTopicForTurn, setPendingClarification, upsertTopic,
  type ConversationTopicState, type PendingClarification,
} from "./ConversationTopicState.ts";
import type { SemanticCompilerTelemetry } from "./SemanticCompiler.ts";
import { ontologyHintFor, ontologySignature } from "./IRCapabilityAdapter.ts";
import {
  isScopedSeriesShape, isMonthlySeriesShape, isTypicalMonthlyShape, normalizeToV3, validateFinancialIRv3,
  type FinancialQueryIRv3, type FinancialQueryV3,
} from "./FinancialIRv3.ts";
import { applyTurnAspect } from "./SemanticAspectOverlay.ts";
import { resolvePeriodPt } from "../../analytics/periodResolver.ts";
import { repairSeriesGrain } from "./SeriesGrainRepair.ts";
import { expandIRForPeriods, type MultiPeriodExpansion } from "./MultiPeriodPlan.ts";
import { multiPeriodText, periodCombineResult, wantsPeriodSum } from "./MultiPeriodAnswer.ts";
import { isWholeMonth, netResult, netScope, wantsPeriodAverage, type PeriodCombine } from "./PeriodCalculator.ts";
import { CANONICAL_DEGRADED_NOTE, degradeForCanonicalRead } from "./CanonicalReadFallback.ts";
import { executedIRFrom } from "./ExecutedIRBridge.ts";
import {
  planPreservation, PRESERVATION_FAILURE_REPLY,
  type ExecutedIR, type PreservationResult,
} from "./SemanticPreservation.ts";

export type SemanticPipelineTurn = { reply: string; toolCalls: any[] };

export type SemanticCapabilityRescue = {
  tool: string;
  args: Record<string, unknown>;
  allowed_tools: string[];
  intent: string;
};

export type SemanticPipelineResult = {
  version: "nino_semantic_ir.v3";
  status: SemanticStatus;
  ir: FinancialQueryIR | null;
  ir_v2: FinancialQueryIRv2 | null;
  /** IR composicional (`financial_query_ir.v3`) — verdade executável do turno. */
  ir_v3: FinancialQueryIRv3 | null;
  /** Compatibilidade pedido-vs-executado do turno. */
  preservation: PreservationResult | null;
  /**
   * Diagnóstico factual da resposta. Na lane autoritativa o enforcement final
   * pertence ao ContractFulfillmentGate; aqui apenas produzimos a evidência.
   */
  grounding?: GroundingResult | null;
  validation: PlanValidation | null;
  turn: SemanticPipelineTurn | null;
  deterministic_text: string | null;
  engines: string[];
  topic_state: ConversationTopicState;
  topic_id: string | null;
  rescue: SemanticCapabilityRescue | null;
  errors: string[];
  /** Presente só em `unsupported`: o Core pode tentar o motor canônico do turno. */
  canonical_fallback?: {
    allowed: boolean;
    reason: "no_engine_for_combination" | "intent_unsupported";
    honest_reply: string;
  };
  telemetry: Record<string, unknown>;
};

export type SemanticCompileFn = (args: {
  text: string;
  previous_query: string | null;
  max_queries: number;
  reason: string;
  replan?: {
    current_ir: unknown;
    execution_summary: Array<{ query_id: string; status: string; engine: string | null }>;
    missing_targets: string[];
  } | null;
}) => Promise<{ ir: FinancialQueryIR | null; telemetry: SemanticCompilerTelemetry | null } | null>;

export type SemanticPipelineDeps = {
  compile: SemanticCompileFn;
  runEngine: SemanticEngineRunner;
  /** Opções canônicas do slot — sempre do banco do usuário, nunca da LLM. */
  loadOptions: (slot: string) => Promise<string[]>;
  recordStage: (telemetry: SemanticCompilerTelemetry, stage: "semantic_compiler" | "investigation_replan") => void;
  /**
   * Handler determinístico de gasto típico mensal. Recebe a query v3 já
   * resolvida e devolve o texto pronto + o `executed_ir` real. Ausente = o
   * turno segue pelo caminho de engines normal.
   */
  runTypicalMonthly?: (query: FinancialQueryV3) => Promise<{
    text: string;
    executed_ir: ExecutedIR;
    engine: string;
    result: unknown;
  } | { domain_error: "category_not_found" | "category_ambiguous" } | null>;
};

/**
 * Gasto médio/típico por mês com intervalo de meses nomeados no texto ("entre agosto e outubro", "de julho a setembro"):
 * a janela passa a ser exatamente esse intervalo (meses fechados) e a conta é a média dele. Sem isso a pergunta virava a
 * estatística padrão dos últimos 6 meses e devolvia um número de outro período.
 */
export function withExplicitMonthRange(query: FinancialQueryV3, text: string, now: Date = new Date()): FinancialQueryV3 {
  if (!isTypicalMonthlyShape(query)) return query;
  const period = resolvePeriodPt(text, now);
  if (!period || period.kind !== "range") return query;
  const label = String(period.label ?? "").toLowerCase();
  if (!/^\S+ a \S+$/.test(label)) return query; // só "agosto a outubro" (intervalo nomeado), não "últimos N meses"
  const [y1, m1] = period.from.slice(0, 7).split("-").map(Number);
  const [y2, m2] = period.to.slice(0, 7).split("-").map(Number);
  const months = (y2 * 12 + m2) - (y1 * 12 + m1) + 1;
  if (!(months >= 2 && months <= 24)) return query;
  const wantsMean = /\bm[eé]dia\b/i.test(text);
  return {
    ...query,
    reduce: wantsMean ? "mean" : query.reduce,
    time: { ...query.time, aspect: "last_n_complete", from: period.from, to: period.to, n: months, label: period.label },
  };
}

export type SemanticPipelineInput = {
  text: string;
  acts: DialogueActLabel[];
  constraints: { period: boolean; dimension: boolean; entity: boolean };
  period: { from: string; to: string; label?: string };
  comparison_period?: { from: string; to: string; label?: string } | null;
  /**
   * Períodos resolvidos pelo backend, na ordem pedida (`period_truth.v2`).
   * Dois ou mais = leitura multi-período; a LLM nunca resolve datas.
   */
  periods?: Array<{ from: string; to: string; label?: string }> | null;
  /** O usuário pediu explicitamente comparação entre os períodos? */
  comparison_intent?: boolean;
  /** Conta pedida sobre os períodos, decidida pelo interpretador (`combine`). Sem ela, o texto decide. */
  combine?: PeriodCombine | null;
  previous_query?: string | null;
  topic_state: unknown;
  /** Teto de queries do turno. 1 = comportamento single-query. */
  max_queries?: number;
  /** Loop de investigação (replan) habilitado por flag. */
  investigation_enabled?: boolean;
  /** Relógio do turno — injetado para o resolver temporal ser testável. */
  now?: Date;
  /** `semantic_preservation_v1`: mismatch pedido-vs-executado BLOQUEIA. */
  preservation_enforced?: boolean;
  /** `typical_monthly_v1`: handler determinístico de gasto típico mensal. */
  typical_monthly_enabled?: boolean;
  /** `generic_aggregate_v1`: executor genérico para queries sem motor dedicado. */
  generic_aggregate_enabled?: boolean;
  /**
   * A semântica já veio de ConversationTurnContract v2. Neste modo a pipeline
   * pode traduzir/validar/executar, mas não roda outro classificador lexical.
   */
  authoritative_contract?: boolean;
  failure_reply: string;
};

const SLOT_FIELD: Record<string, "category" | "card" | "account"> = {
  category: "category",
  card: "card",
  account: "account",
};

/** Aplica o slot resolvido no IR guardado, sem recompilar a pergunta. */
export function applyResolvedSlot(
  ir: FinancialQueryIRv2,
  slot: string,
  value: string,
  queryId?: string | null,
): FinancialQueryIRv2 | null {
  const field = SLOT_FIELD[normalizeSlot(slot)];
  if (!field) return null;
  const queries = ir.queries.map((q) => {
    if (queryId && q.id !== queryId) return q;
    const filters = [...q.filters.filter((f) => f.field !== field), { field, op: "eq" as const, value }];
    return { ...q, filters };
  });
  return { ...ir, queries, needs_clarification: [], assumptions: [...ir.assumptions, `slot ${field}=${value}`] };
}

function toolCallsOf(execution: SemanticExecutionResult): any[] {
  return execution.outcomes.map((o, index) => ({
    step_index: index + 1,
    tool_name: o.engine ?? "semantic_unmapped",
    args: o.args,
    result: o.result,
    ok: o.status === "ok",
    duration_ms: o.duration_ms,
    error: o.error,
  }));
}

function deterministicTextOf(execution: SemanticExecutionResult): string {
  return execution.outcomes
    .filter((o) => o.status === "ok")
    .map((o) => semanticBlockText(o.engine, o.result))
    .filter((text): text is string => !!text && text.trim().length > 0)
    .join("\n\n")
    .trim();
}

export async function runSemanticTurn(
  input: SemanticPipelineInput,
  deps: SemanticPipelineDeps,
): Promise<SemanticPipelineResult> {
  const errors: string[] = [];
  const maxQueries = Math.max(1, Math.min(MAX_IR_QUERIES, input.max_queries ?? 1));
  let state = normalizeTopicState(input.topic_state);

  // ---- 1. Pending clarification tem precedência no pipeline legado --------
  // Na lane autoritativa, o Conversation Brain já resolveu answer/follow-up e
  // os slots do turno. Reinterpretar a resposta curta aqui criaria uma segunda
  // autoridade semântica.
  const pending = input.authoritative_contract === true ? null : pendingClarificationOf(state);
  let resumedFromPending = false;
  let pendingIR: FinancialQueryIRv2 | null = null;
  let pendingTelemetry: Record<string, unknown> | null = null;

  if (pending) {
    const resolution = resolvePendingSlot(pending, input.text);
    if (resolution.resolved && resolution.value) {
      const applied = applyResolvedSlot(
        normalizeToV2(pending.ir as FinancialQueryIRv2),
        pending.slot,
        resolution.value,
        pending.query_id,
      );
      if (applied) {
        pendingIR = applied;
        resumedFromPending = true;
        state = clearPendingClarification(state, pending.topic_id);
        pendingTelemetry = {
          pending_clarification: { resumed: true, slot: pending.slot, value: resolution.value },
        };
      }
    } else if (isSlotAnswerAttempt(input.text)) {
      // Resposta ainda ambígua: pergunta de novo com as opções restantes.
      const question = buildClarification({ slot: pending.slot, options: resolution.candidates });
      return {
        version: "nino_semantic_ir.v3",
        status: "clarification_required",
        ir: null, ir_v2: null, ir_v3: null, preservation: null, validation: null,
        turn: { reply: question.reply, toolCalls: [] },
        deterministic_text: null, engines: [],
        topic_state: state, topic_id: pending.topic_id, rescue: null, errors,
        telemetry: {
          version: "nino_semantic_ir.v3",
          semantic_status: "clarification_required",
          dialogue_acts: input.acts,
          pending_clarification: { resumed: false, slot: pending.slot, options: question.options },
        },
      };
    }
  }

  // ---- 2. Topic State ------------------------------------------------------
  const resolution = resolveTopicForTurn({
    state,
    text: input.text,
    acts: input.acts,
    period: { from: input.period.from, to: input.period.to },
    entities: [],
    explicit_period_override: input.constraints.period,
    explicit_entity_override: input.constraints.entity,
  });
  state = resolution.state;
  const topic = resolution.topic;

  // ---- 3. Fast Path / Compiler --------------------------------------------
  let ir: FinancialQueryIR | null = pendingIR as unknown as FinancialQueryIR | null;
  let fast = false;
  let compilerTelemetry: SemanticCompilerTelemetry | null = null;

  if (!ir) {
    const fastIR = input.authoritative_contract === true ? null : fastPathIR({
      text: input.text,
      acts: input.acts,
      constraints: input.constraints,
      period: input.period,
      comparison_period: input.comparison_period ?? null,
    });
    if (fastIR) {
      ir = fastIR;
      fast = true;
    } else {
      const outcome = await deps.compile({
        text: input.text,
        previous_query: input.previous_query ?? topic.original_query ?? null,
        max_queries: maxQueries,
        reason: "semantic_ir_v3",
        replan: null,
      });
      ir = outcome?.ir ?? null;
      compilerTelemetry = outcome?.telemetry ?? null;
      if (compilerTelemetry) deps.recordStage(compilerTelemetry, "semantic_compiler");
    }
  }

  let irV2 = ir ? normalizeToV2(ir, { acts: input.acts, topic_id: topic.topic_id }) : null;
  // Grão diário pedido literalmente ("gráfico diário", "dia a dia") nunca vira
  // soma única ou série mensal por omissão da interpretação.
  // Com contrato autoritativo o reparo já aconteceu no contrato (mesma regra),
  // e mexer só no IR aqui criaria divergência com o pedido canônico.
  if (irV2 && input.authoritative_contract !== true) irV2 = repairSeriesGrain(irV2, input.text).ir;
  // Herança de período do tópico: turno de continuação sem período explícito
  // usa o recorte já combinado ("e por cartão?" mantém os 90 dias).
  const inheritPeriod = input.authoritative_contract !== true
    && !!irV2 && !resolution.created && !input.constraints.period
    && !!topic.period && (topic.period.from !== irV2.period.from || topic.period.to !== irV2.period.to);
  if (inheritPeriod && irV2 && topic.period) {
    irV2 = { ...irV2, period: { ...irV2.period, from: topic.period.from, to: topic.period.to } };
  }
  // ---- 3a. Multi-período: mesmo contrato, um período por execução ---------
  let multiPeriod: MultiPeriodExpansion | null = null;
  const requestedPeriods = (input.periods ?? []).filter((p) => p?.from && p?.to);
  if (irV2 && requestedPeriods.length >= 2) {
    const expansion = expandIRForPeriods(irV2, requestedPeriods, input.comparison_intent === true);
    if (expansion.applied) {
      multiPeriod = expansion;
      irV2 = expansion.ir;
    }
  }

  if (irV2 && input.generic_aggregate_enabled) {
    irV2 = { ...irV2, execution_options: { ...irV2.execution_options, generic_aggregate: true } };
  }
  let validation = irV2 ? validateFinancialPlan(irV2) : null;
  let status = deriveSemanticStatus({ ir: irV2, validation });

  // ---- 3a'. Degradação canônica de EXECUÇÃO (nunca reinterpretação) --------
  // `unsupported` com motor seguro capaz de satisfazer o MESMO pedido não pode
  // virar texto genérico. O parser legado não é consultado aqui.
  let canonicalDegradation: string[] | null = null;
  if (input.authoritative_contract !== true
    && status === "unsupported" && irV2 && irV2.intent !== "unsupported") {
    const degraded = degradeForCanonicalRead(irV2);
    if (degraded) {
      const nextValidation = validateFinancialPlan(degraded.ir);
      const nextStatus = deriveSemanticStatus({ ir: degraded.ir, validation: nextValidation });
      if (nextStatus === "executable") {
        irV2 = degraded.ir;
        validation = nextValidation;
        status = nextStatus;
        canonicalDegradation = degraded.changes;
      }
    }
  }

  // ---- 3b. IR composicional v3 + aspecto temporal determinístico ----------
  // O período deixa de ser envelope do turno e passa a ser propriedade de CADA
  // query; o aspecto (hábito, meses fechados, projeção, tendência) sai do
  // resolver pt-BR, nunca da LLM.
  const now = input.now ?? new Date();
  const today = localToday(null, now);
  let irV3: FinancialQueryIRv3 | null = null;
  let irV3Errors: string[] = [];
  let aspectApplied = false;
  let aspectName: string | null = null;
  let preservation: PreservationResult | null = null;
  if (irV2) {
    // Multi-período em leque: cada query já carrega o SEU período, resolvido pela autoridade temporal. Reler o
    // texto aqui ("média por mês de agosto a outubro" → série sobre o intervalo todo) trocava a janela de cada
    // query e o gate de cumprimento bloqueava a resposta (window_changed). Nesse caso o texto não reescreve janela.
    const fanoutWindows = multiPeriod?.mode === "fanout";
    const overlay = fanoutWindows
      ? { ir: normalizeToV3(irV2, { today }), applied: false, aspect: { aspect: "calendar" } as { aspect: string } }
      : applyTurnAspect(
        normalizeToV3(irV2, { today }),
        input.text,
        now,
      );
    irV3 = overlay.ir;
    aspectApplied = overlay.applied;
    aspectName = overlay.aspect.aspect;
    irV3Errors = validateFinancialIRv3(irV3);
    if (irV3Errors.length) errors.push(...irV3Errors.map((e) => `ir_v3:${e}`));
  }

  const baseTelemetry = (): Record<string, unknown> => ({
    version: "nino_semantic_ir.v3",
    semantic_status: status,
    dialogue_acts: input.acts,
    fast_path: fast,
    authoritative_contract: input.authoritative_contract === true,
    resumed_from_pending: resumedFromPending,
    topic: {
      topic_id: topic.topic_id,
      subject: topic.subject,
      resumed_topic_id: resolution.resumed_topic_id,
      created: resolution.created,
      inherited_period: !input.constraints.period && !resolution.created,
      topics_open: state.topics.length,
    },
    intent: irV2?.intent ?? null,
    source: ir?.source ?? null,
    query_count: irV2?.queries.length ?? 0,
    max_queries: maxQueries,
    unsupported_reason: irV2?.unsupported_reason ?? null,
    unsupported_queries: validation?.unsupported_queries ?? [],
    mapped_tools: validation?.mapped.map((m) => m.tool) ?? [],
    plan_errors: validation?.errors ?? [],
    compiler: compilerTelemetry,
    multi_period: multiPeriod
      ? {
        mode: multiPeriod.mode,
        periods: multiPeriod.periods.map((p) => `${p.label}:${p.from}..${p.to}`),
        comparison_intent: input.comparison_intent === true,
        reason: multiPeriod.reason,
      }
      : { mode: "none", periods: requestedPeriods.length },
    canonical_degradation: canonicalDegradation,
    ir_v3: irV3
      ? {
        version: irV3.version,
        aspect: aspectName,
        aspect_overlay_applied: aspectApplied,
        errors: irV3Errors,
        queries: irV3.queries.map((q) => ({
          id: q.id, metric: q.metric, aspect: q.time.aspect, grain: q.grain,
          reduce: q.reduce, from: q.time.from, to: q.time.to,
          exclude_partial: q.time.exclude_partial,
          filters: q.filters.map((f) => `${f.field}=${String(f.value)}`),
        })),
      }
      : null,
    ...(pendingTelemetry ?? {}),
  });

  // ---- 4. Clarificação determinística com opções reais --------------------
  if (status === "clarification_required" && validation) {
    const slot = validation.clarification_required[0] ?? "unknown";
    const options = await deps.loadOptions(slot).catch(() => [] as string[]);
    const question = buildClarification({ slot, options });
    const pendingNext: PendingClarification = {
      topic_id: topic.topic_id,
      slot: question.slot,
      options: question.options,
      period: { from: input.period.from, to: input.period.to },
      query_id: irV2?.queries[0]?.id ?? null,
      ir: irV2,
    };
    state = setPendingClarification(
      upsertTopic(state, { ...topic, ir: irV2, status: "clarifying", updated_at: new Date().toISOString() }, true),
      pendingNext,
    );
    return {
      version: "nino_semantic_ir.v3",
      status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
      turn: { reply: question.reply, toolCalls: [] },
      deterministic_text: null, engines: [],
      topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
      telemetry: {
        ...baseTelemetry(),
        clarification: { slot: question.slot, options: question.options, options_source: options.length ? "database" : "empty" },
        executed_by: "clarification",
        action_planner_used_for_tool_choice: false,
      },
    };
  }

  // ---- 5. Unsupported: degradação para motor canônico, senão falha honesta --
  // `unsupported` significa "o IR não achou motor", NÃO "não há resposta". Antes
  // isso descartava a capability determinística que o roteador já tinha escolhido
  // (era assim que "estou melhorando ou piorando?" — que tem
  // `assess_financial_health` — virava falha honesta com motivo errado).
  if (status === "unsupported") {
    state = upsertTopic(state, { ...topic, ir: irV2, status: "answered", updated_at: new Date().toISOString() }, true);
    const gaps = ontologyGaps(irV2, validation);
    return {
      version: "nino_semantic_ir.v3",
      status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
      // Sem `turn`: quem decide é o AgentCore — motor canônico do turno, se
      // existir; senão o texto honesto abaixo, com o motivo VERDADEIRO.
      turn: null,
      deterministic_text: null, engines: [],
      topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
      canonical_fallback: {
        allowed: true,
        reason: gaps.length ? "no_engine_for_combination" : "intent_unsupported",
        honest_reply: unsupportedReply(gaps, requestedPeriods.length > 0 || input.constraints.period),
      },
      telemetry: {
        ...baseTelemetry(),
        unsupported_ontology: gaps,
        executed_by: "canonical_fallback_offered",
        action_planner_used_for_tool_choice: false,
      },
    };
  }

  // ---- 6. Falha de compilação ------------------------------------------------
  // Uma lane autoritativa nunca devolve o mesmo turno ao roteador legado:
  // falha fechado. Callers antigos preservam o comportamento anterior.
  if (status !== "executable" || !irV2 || !validation) {
    const authoritative = input.authoritative_contract === true;
    return {
      version: "nino_semantic_ir.v3",
      status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
      turn: authoritative ? { reply: input.failure_reply, toolCalls: [] } : null,
      deterministic_text: null, engines: [],
      topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
      telemetry: {
        ...baseTelemetry(),
        executed_by: authoritative ? "contract_failed_closed" : "legacy_router",
        action_planner_used_for_tool_choice: authoritative ? false : true,
      },
    };
  }

  // ---- 6b. Handler determinístico: gasto típico mensal por categoria ------
  // "quanto eu gasto por mês com alimentação?" não é soma de recorte: é
  // estatística de meses FECHADOS, com mediana declarada e ressalva de
  // cobertura. Antes essa pergunta era respondida com o mês corrente parcial.
  const typicalBase = irV3?.queries.length === 1
    && (isTypicalMonthlyShape(irV3.queries[0]) || isMonthlySeriesShape(irV3.queries[0]) || isScopedSeriesShape(irV3.queries[0]))
    ? irV3.queries[0]
    : null;
  // "Média de gasto por mês entre agosto e outubro": o intervalo de meses dito vale mais que a janela padrão de 6 meses.
  const typicalQuery = typicalBase ? withExplicitMonthRange(typicalBase, input.text) : null;
  if (typicalQuery && input.typical_monthly_enabled && deps.runTypicalMonthly) {
    let handlerFailed = false;
    const handled = await deps.runTypicalMonthly(typicalQuery).catch(() => {
      handlerFailed = true;
      return null;
    });
    if (handled && "domain_error" in handled) {
      const options = await deps.loadOptions("category").catch(() => [] as string[]);
      const honest = handled.domain_error === "category_ambiguous"
        ? `Encontrei mais de uma categoria parecida. Qual delas você quer usar${options.length ? `: ${options.slice(0, 5).join(", ")}` : ""}?`
        : domainFailureReply("category", options);
      state = upsertTopic(state, {
        ...topic, ir: irV2, execution_summary: { engines: [], complete: false },
        status: "answered", updated_at: new Date().toISOString(),
      }, true);
      return {
        version: "nino_semantic_ir.v3",
        status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
        turn: { reply: honest, toolCalls: [] }, deterministic_text: honest, engines: [],
        topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
        telemetry: {
          ...baseTelemetry(), typical_monthly: { ran: true, domain_error: handled.domain_error },
          executed_by: "honest_domain_failure", early_exit_stage: "typical_monthly",
          action_planner_used_for_tool_choice: false,
        },
      };
    }
    if (handled && "executed_ir" in handled) {
      preservation = planPreservation([{ requested: typicalQuery, executed: handled.executed_ir }]);
      const blocked = input.authoritative_contract !== true
        && input.preservation_enforced === true
        && !preservation.compatible;
      state = upsertTopic(state, {
        ...topic, ir: irV2,
        execution_summary: { engines: [handled.engine], complete: !blocked },
        status: blocked ? "open" : "answered",
        updated_at: new Date().toISOString(),
      }, true);
      return {
        version: "nino_semantic_ir.v3",
        status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
        turn: {
          reply: blocked ? PRESERVATION_FAILURE_REPLY : handled.text,
          toolCalls: [{
            step_index: 1, tool_name: handled.engine, args: { query_id: typicalQuery.id },
            result: handled.result, ok: true, duration_ms: 0, error: null,
          }],
        },
        deterministic_text: blocked ? null : handled.text,
        engines: [handled.engine],
        topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
        telemetry: {
          ...baseTelemetry(),
          typical_monthly: { ran: true, blocked },
          preservation: { compatible: preservation.compatible, mismatches: preservation.mismatches },
          executed_by: blocked ? "preservation_blocked" : "typical_monthly_handler",
          early_exit_stage: "typical_monthly",
          action_planner_used_for_tool_choice: false,
        },
      };
    }
    // Um shape mensal típico nunca cai na engine genérica: ela executaria soma
    // ou tendência de outro período e repetiria exatamente o incidente real.
    if (handlerFailed || handled === null) {
      errors.push(handlerFailed ? "typical_monthly_handler_failed" : "typical_monthly_unhandled");
      state = upsertTopic(state, {
        ...topic, ir: irV2, execution_summary: { engines: [], complete: false },
        status: "open", updated_at: new Date().toISOString(),
      }, true);
      return {
        version: "nino_semantic_ir.v3",
        status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
        turn: { reply: input.failure_reply, toolCalls: [] }, deterministic_text: null, engines: [],
        topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
        telemetry: {
          ...baseTelemetry(), typical_monthly: { ran: true, failed: true },
          executed_by: "typical_monthly_failed", early_exit_stage: "typical_monthly",
          action_planner_used_for_tool_choice: false,
        },
      };
    }
  }

  // ---- 7. Execução determinística + investigação --------------------------
  const wantsInvestigation = input.investigation_enabled !== false && irV2.intent === "investigate";
  let execution: SemanticExecutionResult;
  let claims: EvidenceClaimSet;
  let completeness: CompletenessResult;
  let replanCount = 0;
  let replanReasons: string[] = [];
  let investigationTimedOut = false;

  if (wantsInvestigation) {
    const outcome = await runSemanticInvestigation({
      question: input.text,
      ir: irV2,
      validation,
      runner: deps.runEngine,
      replan: async (request) => {
        const revised = await deps.compile({
          text: request.original_question,
          previous_query: topic.original_query ?? null,
          max_queries: Math.max(2, maxQueries),
          reason: "semantic_ir_v3_replan",
          replan: {
            current_ir: request.ir,
            execution_summary: request.execution_summary,
            missing_targets: request.missing_targets,
          },
        });
        if (revised?.telemetry) deps.recordStage(revised.telemetry, "investigation_replan");
        if (!revised?.ir) return null;
        const replanned = normalizeToV2(revised.ir, { acts: input.acts, topic_id: topic.topic_id });
        return input.generic_aggregate_enabled
          ? { ...replanned, execution_options: { generic_aggregate: true } }
          : replanned;
      },
    });
    execution = outcome.execution;
    claims = outcome.claims;
    completeness = outcome.completeness;
    irV2 = outcome.ir;
    validation = outcome.validation;
    replanCount = outcome.replan_count;
    replanReasons = outcome.replan_reasons;
    investigationTimedOut = outcome.timed_out;
  } else {
    execution = await executeSemanticPlan({ ir: irV2, validation, runner: deps.runEngine });
    claims = buildEvidenceClaims(irV2, execution);
    completeness = checkCompleteness({ ir: irV2, execution, claims });
  }

  // ---- 8. Resposta determinística + Grounding ----------------------------
  const multiOutcomes = execution.outcomes.map((o) => ({
    query_id: o.query_id, engine: o.engine, status: o.status, result: o.result,
  }));
  // Conta sobre períodos ("somando agosto, setembro e outubro", "média por mês de agosto a outubro"): o resultado
  // é derivado dos totais já executados pela calculadora determinística e entra como claim, para o grounding
  // aceitá-lo como evidência (conta exata sobre números do motor, nunca estimativa).
  const fanout = !!multiPeriod && multiPeriod.mode === "fanout" && input.comparison_intent !== true;
  const combineOp: PeriodCombine | null = !fanout || input.combine === "net" ? null
    : input.combine ?? (wantsPeriodSum(input.text) ? "sum" : wantsPeriodAverage(input.text) ? "average" : null);
  // Resultado do período (receitas − gastos) sobre a mesma janela: duas leituras de fluxo, a conta é do código.
  let netHeadline: string | null = null;
  if (input.combine === "net") {
    const flowTotal = (kind: "income" | "expense") => {
      const hit = execution.outcomes.find((o) => o.status === "ok" && (o.result as any)?.metric === kind);
      const raw = (hit?.result as any)?.total_metric ?? (hit?.result as any)?.totals?.[kind];
      return raw == null || !Number.isFinite(Number(raw)) ? null : Number(raw);
    };
    const net = netResult(flowTotal("income"), flowTotal("expense"), netScope(input.period));
    if (net) {
      netHeadline = net.headline;
      claims = { ...claims, claims: [...claims.claims, { id: "c_period_net", query_id: "period_net", type: "money", value: Math.abs(net.value), label: "net_of_period", rank: null, engine: "period_calculator.v1" }] as typeof claims.claims };
    }
  }
  const periodsAreMonths = !!multiPeriod && multiPeriod.periods.every((p) => isWholeMonth(p.from, p.to));
  if (combineOp && multiPeriod) {
    const result = periodCombineResult({ outcomes: multiOutcomes, labels: multiPeriod.labels, periodOrder: multiPeriod.periods.map((p) => p.label) }, combineOp);
    if (result) {
      const extra = [{ id: "c_period_combine", query_id: "multi_period_combine", type: "money", value: result.value, label: combineOp === "sum" ? "sum_of_periods" : "average_of_periods", rank: null, engine: "period_calculator.v1" }];
      if (result.value < 0) extra.push({ id: "c_period_combine_abs", query_id: "multi_period_combine", type: "money", value: Math.abs(result.value), label: "sum_of_periods", rank: null, engine: "period_calculator.v1" });
      if (combineOp === "average") extra.push({ id: "c_period_combine_total", query_id: "multi_period_combine", type: "money", value: result.total, label: "sum_of_periods", rank: null, engine: "period_calculator.v1" });
      claims = { ...claims, claims: [...claims.claims, ...extra] as typeof claims.claims };
    }
  }
  const labeled = multiPeriod && multiPeriod.mode === "fanout"
    ? multiPeriodText({
      outcomes: multiOutcomes,
      labels: multiPeriod.labels,
      periodOrder: multiPeriod.periods.map((p) => p.label),
      comparison_intent: input.comparison_intent === true,
      combine: combineOp,
      monthly: periodsAreMonths,
    })
    : null;
  const flowBody = labeled ?? deterministicTextOf(execution);
  const body = netHeadline && flowBody ? `${netHeadline}\n\n${flowBody}` : flowBody;
  const deterministic = body && canonicalDegradation?.length
    ? `${CANONICAL_DEGRADED_NOTE}\n\n${body}`
    : body;
  const grounding: GroundingResult | null = deterministic ? groundReply({ reply: deterministic, claims }) : null;

  // Preservação pedido-vs-executado: a MESMA função usada pelo planner e pelo
  // grounding. Filtro perdido, janela trocada ou estatística diferente do que
  // foi pedido não é "aproximação" — é resposta a outra pergunta.
  if (irV3) {
    const byQuery = new Map(execution.outcomes.map((o) => [o.query_id, o]));
    preservation = planPreservation(irV3.queries.map((q) => {
      const outcome = byQuery.get(q.id);
      const executed: ExecutedIR | null = outcome?.status === "ok"
        ? executedIRFrom(q, outcome.result)
        : null;
      return { requested: q, executed };
    }));
  }
  // Preservation/Grounding continuam calculando evidência, mas na lane
  // autoritativa o ÚNICO enforcement desses contratos ocorre no
  // ContractFulfillmentGate do runtime. Isso evita dois gates com decisões
  // divergentes. Callers legados preservam o bloqueio local.
  const preservationBlocked = input.authoritative_contract !== true
    && input.preservation_enforced === true
    && !!preservation && !preservation.compatible;
  const groundingBlocked = input.authoritative_contract !== true
    && !!grounding && !grounding.ok;

  const okToAnswer = !!deterministic
    && (completeness.complete || completeness.partial_allowed)
    && !groundingBlocked
    && !preservationBlocked;
  if (!okToAnswer) errors.push("semantic_gate_blocked");
  if (preservationBlocked) errors.push("preservation_mismatch");

  // Falha de DOMÍNIO (entidade inexistente) não é falha de infraestrutura: a
  // resposta honesta e específica sai aqui mesmo, sem devolver autoridade ao
  // ActionPlanner e sem a mensagem genérica de "não consegui consultar".
  const domainFailure = !okToAnswer
    ? execution.outcomes.find((o) => o.status === "failed" && DOMAIN_ERROR_RX.test(String(o.error ?? "")))
    : null;
  if (domainFailure) {
    const slot = /card/.test(String(domainFailure.error)) ? "card" : "category";
    const options = await deps.loadOptions(slot).catch(() => [] as string[]);
    const honest = domainFailureReply(slot, options);
    state = upsertTopic(state, {
      ...topic, ir: irV2,
      execution_summary: { engines: execution.engines, complete: false },
      status: "answered", updated_at: new Date().toISOString(),
    }, true);
    return {
      version: "nino_semantic_ir.v3",
      status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
      turn: { reply: honest, toolCalls: toolCallsOf(execution) },
      deterministic_text: honest,
      engines: execution.engines,
      topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
      telemetry: {
        ...baseTelemetry(),
        execution: {
          engines: execution.engines, complete: false,
          failed_queries: execution.failed_queries, duration_ms: execution.duration_ms,
        },
        domain_failure: { error: domainFailure.error, slot, options_count: options.length },
        executed_by: "honest_domain_failure",
        action_planner_used_for_tool_choice: false,
      },
    };
  }

  if (preservationBlocked) {
    state = upsertTopic(state, {
      ...topic, ir: irV2,
      execution_summary: { engines: execution.engines, complete: false },
      status: "open", updated_at: new Date().toISOString(),
    }, true);
    return {
      version: "nino_semantic_ir.v3",
      status, ir, ir_v2: irV2, ir_v3: irV3, preservation, validation,
      turn: { reply: PRESERVATION_FAILURE_REPLY, toolCalls: toolCallsOf(execution) },
      deterministic_text: null,
      engines: execution.engines,
      topic_state: state, topic_id: topic.topic_id, rescue: null, errors,
      telemetry: {
        ...baseTelemetry(),
        preservation: { compatible: false, enforced: true, mismatches: preservation!.mismatches },
        executed_by: "preservation_blocked",
        action_planner_used_for_tool_choice: false,
      },
    };
  }

  const first = validation.mapped[0];
  const rescue = !okToAnswer && first
    ? {
      tool: first.tool,
      args: first.args as Record<string, unknown>,
      allowed_tools: [...new Set(validation.mapped.map((m) => m.tool))],
      intent: irV2.intent,
    }
    : null;

  state = upsertTopic(state, {
    ...topic,
    ir: irV2,
    execution_summary: { engines: execution.engines, complete: execution.complete },
    status: okToAnswer ? "answered" : "open",
    updated_at: new Date().toISOString(),
  }, true);

  return {
    version: "nino_semantic_ir.v3",
    status, ir, ir_v2: irV2, ir_v3: irV3, preservation, grounding, validation,
    turn: okToAnswer ? { reply: deterministic, toolCalls: toolCallsOf(execution) } : null,
    deterministic_text: deterministic || null,
    engines: execution.engines,
    topic_state: state,
    topic_id: topic.topic_id,
    rescue,
    errors,
    telemetry: {
      ...baseTelemetry(),
      execution: {
        complete: execution.complete,
        engines: execution.engines,
        failed_queries: execution.failed_queries,
        duration_ms: execution.duration_ms,
      },
      claims_count: claims.claims.length,
      completeness: {
        complete: completeness.complete,
        fulfilled: completeness.fulfilled_targets,
        missing: completeness.missing_targets.map((m) => m.id),
      },
      grounding: grounding ? { ok: grounding.ok, violations: grounding.violations } : null,
      preservation: preservation
        ? { compatible: preservation.compatible, enforced: input.preservation_enforced === true, mismatches: preservation.mismatches }
        : null,
      investigation: wantsInvestigation
        ? { ran: true, replan_count: replanCount, max_replans: MAX_REPLANS, reasons: replanReasons, timed_out: investigationTimedOut }
        : { ran: false },
      executed_by: okToAnswer ? "semantic_query_executor" : (rescue ? "semantic_rescue" : "gate_blocked"),
      // Turno `executable` nunca devolve escolha de ferramenta ao ActionPlanner,
      // nem no rescue: o rescue continua no MESMO caminho semântico.
      action_planner_used_for_tool_choice: false,
    },
  };
}

/** Resposta curta ("Nubank", "o azul") é tentativa de responder ao slot. */
export function isSlotAnswerAttempt(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (t.length > 40) return false;
  return t.split(/\s+/).length <= 5 && !/\?$/.test(t);
}

/** Erros de domínio: a entidade pedida não existe na base do usuário. */
const DOMAIN_ERROR_RX = /(card_not_found|category_not_found|account_not_found|goal_not_found|merchant_not_found)/i;

function domainFailureReply(slot: string, options: string[]): string {
  const list = options.slice(0, 6).join(", ");
  if (slot === "card") {
    return options.length
      ? `Não encontrei esse cartão na sua base. Os cartões que você tem cadastrados são: ${list}. Me diga qual deles que eu refaço a leitura.`
      : "Não encontrei esse cartão na sua base — e também não vejo nenhum cartão cadastrado ainda. Se me disser o cartão certo, eu refaço a leitura.";
  }
  return options.length
    ? `Não encontrei essa categoria na sua base. As que existem são: ${list}. Me diga qual delas que eu refaço a conta.`
    : "Não encontrei essa categoria na sua base. Me diga o nome que aparece nos seus lançamentos que eu refaço a conta.";
}

// ---------------------------------------------------------------------------
// Lacuna de ontologia (`nino_ontology.v1`)
//
// `unsupported` deixa de ser uma mensagem genérica: registramos QUAL combinação
// métrica/operação não tem motor (telemetria auditável para o backlog) e o texto
// honesto explica a limitação real, sem falar de "janela de comparação" quando o
// problema é outro.
// ---------------------------------------------------------------------------
function ontologyGaps(
  ir: FinancialQueryIRv2 | null,
  validation: PlanValidation | null,
): string[] {
  if (!ir) return [];
  const unmapped = new Set(
    (validation?.mapped ?? []).length
      ? ir.queries
        .filter((q) => !validation!.mapped.some((m) => m.query_id === q.id))
        .map((q) => q.id)
      : ir.queries.map((q) => q.id),
  );
  const gaps = ir.queries
    .filter((q) => unmapped.has(q.id))
    .map((q) => {
      const hint = ontologyHintFor(q);
      return hint ? `${ontologySignature(q)} → sugerido: ${hint}` : ontologySignature(q);
    });
  return [...new Set(gaps)].slice(0, 6);
}

export function unsupportedReply(gaps: string[], periodKnown = false): string {
  // Nunca "tente mais tarde": não é falha passageira, e repetir daria o mesmo
  // resultado. Diz o que dá para fazer agora, em linguagem de gente.
  if (gaps.length) {
    return "Esse recorte exato eu ainda não consigo montar, e prefiro não te dar um número que responda outra pergunta.\n\n"
      + "Posso te mostrar *onde você mais gastou* nesse período ou *quanto foi em uma categoria específica*. Qual prefere?";
  }
  // Período já dito NUNCA é pedido de novo: foi exatamente assim que o Nino
  // respondeu "me diga o período" para quem tinha escrito "julho e agosto".
  if (periodKnown) {
    return "Entendi o período, mas essa conta do jeito que você pediu eu ainda não fecho com número confiável.\n\n"
      + "Posso te trazer o *total* desse período ou *onde mais pesou*. Quer que eu vá por aí?";
  }
  return "Essa eu ainda não consigo responder com número confiável.\n\n"
    + "Me diga o período e o que você quer ver (um total, uma categoria ou uma comparação) que eu monto certinho.";
}
