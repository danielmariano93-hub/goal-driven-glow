// AgentCoreV2 (`nino_conversation_brain.v1`)
//
// Pilot entrypoint da Conversation Architecture V2:
//   mensagem -> Conversation Brain -> Turn Contract -> runtime determinístico
//   -> Financial IR/Action IR -> engines/draft -> resposta.
//
// O AgentCore legado continua disponível como fallback e para fast paths
// estritamente determinísticos durante a migração. Quando a flag está OFF,
// comportamento é 100% legado. Quando está ON, parser/router deixam de ser a
// autoridade primária dos turnos normais.
// deno-lint-ignore-file no-explicit-any

import { handleTurn as handleLegacyTurn, type HandleTurnInput, type HandleTurnResult } from "./AgentCore.ts";
import { service } from "./service.ts";
import { stageTimings } from "./StageTimings.ts";
import { isEnabled } from "./FeatureFlags.ts";
import { loadHistory, withoutCurrentTurn } from "./ConversationHistory.ts";
import { resolveSession } from "./SessionManager.ts";
import { loadConversationMemory, saveConversationMemory, type ConversationMemory } from "./ConversationMemory.ts";
import { loadWorkflow } from "./WriteWorkflowManager.ts";
import {
  interpreterPromptVariant,
  dialogueActsFromContract, interpretConversationTurn, isProviderCapacityFailure, isProviderStructuredFailure, TECHNICAL_FALLBACK_REPLY, withoutStaleScope,
} from "./ConversationAuthority.ts";
import {
  comparisonPeriodExpressions, normalizeConversationTurnContract, normalizePeriodExpressions,
  type CanonicalConversationTurnContract, type ConversationTurnContract,
} from "./ConversationTurnContract.ts";
import { executeBrainWriteTurn } from "./ConversationBrainRuntime.ts";
import { createTurnEvidenceCache } from "./TurnEvidenceCache.ts";
import { classifyConfirmationAct } from "./ConfirmationVocabulary.ts";
import { findPending, type PendingRow } from "./PendingConfirmations.ts";
import { confirmAndBuildReceipt } from "./ConfirmAndReceipt.ts";
import { proposalFollowUpOf } from "./ConfirmationFastPath.ts";
import { parseBankNotification } from "./BankNotificationParser.ts";
import { claimsCompletedWrite, NO_WRITE_HAPPENED_REPLY } from "./WriteClaimGuard.ts";
import { DEFAULT_FAST_LOG_TOKEN, detectFastLog, loadFastLogToken } from "./FastLog.ts";
import { classifyBenefitMessage } from "../benefitFastLog.ts";
import { enqueueReply } from "./OutboundQueue.ts";
import { sanitizeUserFacingText } from "./UserSafeError.ts";
import { contractRepairHint, isRepairableFailure, isTransientInterpreterFailure, selfRepairHint, SELF_REPAIR_VERSION } from "./SelfRepair.ts";
import { humanizeReply } from "./ReplyHumanizer.ts";
import {
  explainProactiveBody, loadRecentProactive, NO_RECENT_PROACTIVE_REPLY, proactiveContextBlock, type RecentProactive,
} from "./ProactiveExplain.ts";
import { runtimeContext } from "./RuntimeContract.ts";
import { buildTurnPlan } from "./ConversationOrchestrator.ts";
import { runSemanticTurn } from "./SemanticTurnPipeline.ts";
import { runTool } from "./ToolRuntime.ts";
import { getState, patchState } from "./StateManager.ts";
import { loadClarificationOptions } from "./SemanticClarificationOptions.ts";
import {
  loadMonthlyExpenseBuckets, resolveCategoryIdsByName, typicalMonthlyExecutedIR,
  typicalMonthlyPolicy, typicalMonthlyText,
} from "./handlers/TypicalMonthlyHandler.ts";
import {
  loadMonthlySpendingSeries, monthlySeriesExecutedIR, monthlySpendingSeriesText,
} from "./handlers/MonthlySeriesHandler.ts";
import { MAX_IR_QUERIES, type DialogueActLabel } from "./FinancialQueryIR.ts";
import { executionPlanTelemetry } from "./ExecutionPlanTelemetry.ts";
import { inheritedScopeNote, type ScopeFilter } from "./InheritedScopeNote.ts";
import { estimateCost } from "./Observability.ts";
import { PROTECTED_ENGINE_FAILURE_REPLY, READ_ENGINE_FAILURE_REPLY } from "./ProtectedAnalyticalRouting.ts";
import { executeDeterministicCapability } from "./DeterministicAnswers.ts";
import { resolveV2DeterministicReadCapability } from "./V2DeterministicHumanGate.ts";
import { resolveBrainAdvisory } from "./BrainAdvisoryBridge.ts";
import { chronologicalComparisonPair, resolvePeriodExpressions } from "../../analytics/multiPeriodResolver.ts";
import { mergeContiguous, splitWholeMonths } from "./PeriodCalculator.ts";
import { alignTurnPeriods, sameWindowComparison } from "./SameWindowGuard.ts";
import { groundComparisonTurn, scopeForSingleComparison } from "./IndependentTemporalOracle.ts";
import { createTopicRepository, keywordsOf, type TopicRepository } from "./TopicRepository.ts";
import { resolveConversation, type ResolverOutput } from "./ConversationResolver.ts";
import { detectContinuationOffer, resolveContinuation } from "./ContinuationContract.ts";
import { detectExpectation } from "./ConversationExpectation.ts";
import { learnFromTurn } from "./LearningLoop.ts";
import { loadBrainMemory } from "./BrainUserContext.ts";
import { resolveNarrowDeterministicTurn } from "./NarrowDeterministicGate.ts";
import { compileDeterministicConversationTurn } from "./DeterministicConversationCompiler.ts";
import {
  advanceReferences, captureReferenceObjects, invalidateReferences, referenceFromOpenDraft, withOpenDraftReference,
} from "./ConversationReferenceStore.ts";
import {
  applyGroundedReferenceScope, executedReferenceScope, groundTurnContract,
} from "./GroundingEngine.ts";
import { buildFinancialReadContract } from "./FinancialReadContract.ts";
import { compileFinancialReadFromTurn } from "./TurnContractFinancialAdapter.ts";
import { verifyFinancialFulfillment } from "./ContractFulfillmentGate.ts";
import { verifyRequestedPeriodsExecuted } from "./RequestedPeriodGate.ts";
import { resolveGroundedComparisonFollowup } from "./GroundedComparisonFollowup.ts";
import { goalNextStepContract, structuredContinuationContract } from "./StructuredContinuation.ts";
import { activeGoalFromTurn } from "./GoalReference.ts";
import {
  askGoalQuestion,
  catalogGoal,
  dialogueTrace,
  type DialogueGoal,
  type DialogueResolution,
  type DialogueState,
  goalNextStepOfferText,
  loadGoalCatalog,
  namedGoalReferenceContract,
  nextDialogueState,
  normalizeDialogueState,
  offerGoalFromReply,
  resolveDialogueTurn,
  servedNextStepGoal,
  turnGoalFallback,
  goalsNamedIn,
  asksPlainNextStep,
  goalReadFromMetaMention,
} from "./DialogueState.ts";
import { applyImplicitPeriodToClarification, resolveImplicitPeriod } from "./ImplicitPeriodPolicy.ts";
import { comparablePrevious } from "../../analytics/periodResolver.ts";
import type { MemoryFact } from "./MemoryStore.ts";
import { writeDurableMemory } from "./MemoryWriter.ts";
import { buildRelationshipContext } from "../../finance-core/memoryProfile.ts";
import { ASK_WHICH_MARKER, detectInvestmentContribution } from "../../finance-core/investmentIntent.ts";
import { create_investment_contribution_draft, loadInvestmentChoices } from "../goalHabitTools.ts";
import { canonicalLifeKey } from "../../finance-core/memoryKeys.ts";
import {
  composeConversationalReply, type ComposeKind, type ComposeResult,
} from "../v3/ConversationalComposerV3.ts";
import { executeAdvisorReasoning, isAdvisorReasoningKind } from "../v3/AdvisorReasoningV3.ts";
import { semanticInterpreterV3PromptInfo } from "../v3/SemanticInterpreterV3.ts";
import { turnTraceColumns, type TurnTraceState } from "./TurnTrace.ts";
import { executeSpendingGoalAdvice } from "./SpendingGoalTools.ts";
import { executeCategoryReading, executePeriodReview, reviewPeriodFor } from "../v3/PeriodReviewV3.ts";
import {
  capSeriesWindow, loadScopedSeries, SCOPED_SERIES_ENGINE, scopedSeriesExecutedIR, scopedSeriesText,
} from "./handlers/ScopedSeriesHandler.ts";
import { parseAmountCorrection } from "./DraftCorrection.ts";
import { isScopedSeriesGrain } from "./SeriesGrain.ts";

const BRAIN_MODEL = "openai/gpt-oss-120b";

function looksLikeBulkOrDocument(text: string): boolean {
  const raw = String(text ?? "");
  const lines = raw.split(/\n+/).filter((line) => line.trim().length > 0);
  const moneyHits = raw.match(/(?:r\$\s*)?\d+[.,]\d{2}/gi)?.length ?? 0;
  return raw.length > 1800 || (lines.length >= 4 && moneyHits >= 3);
}

function normalizeShort(text: string): string {
  return String(text ?? "").toLowerCase().normalize("NFD")
    .replace(/\p{Diacritic}/gu, "").replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ").trim();
}

function safeReply(text: string, dataText = ""): string {
  return sanitizeUserFacingText(humanizeReply(String(text ?? "").trim() || "Certo.", dataText), "AI_TEMPORARY_UNAVAILABLE", dataText);
}

/**
 * Texto dos dados do usuário que sustentam a resposta. Estabelecimento chamado
 * "Lovable", "OpenAI" ou "Claude Code" é conteúdo da evidência, não vazamento de
 * infraestrutura: sem isso, qualquer lista que o citasse virava "tente de novo".
 */
function evidenceDataText(toolCalls: Array<{ result?: unknown }> | undefined, result: unknown): string {
  try {
    const parts = [...(toolCalls ?? []).map((c) => c?.result), result].filter((v) => v != null);
    return JSON.stringify(parts).slice(0, 300_000).toLowerCase();
  } catch {
    return "";
  }
}

function runtimeFailureContract(reply: string): CanonicalConversationTurnContract {
  return {
    version: "conversation_turn_contract.v2",
    act: "conversational",
    mode: "converse",
    domain: "conversation",
    canonical_request: null,
    inherit_focus: false,
    focus: {
      category: null,
      merchant: null,
      goal: null,
      period_expression: null,
      period_expressions: [],
    },
    action: null,
    direct_reply: reply,
    clarification_question: null,
    resolution: {
      intent: "resolved",
      reference: "not_applicable",
      time: "not_applicable",
      entity: "not_applicable",
      action: "not_applicable",
    },
    reference: null,
    financial_read: null,
    advisory_kind: null,
  };
}

function constraintsFromContract(contract: ConversationTurnContract, _canonical: string) {
  const semanticQueries = contract.financial_read?.queries ?? [];
  return {
    period: normalizePeriodExpressions(contract.focus).length > 0,
    entity: Boolean(
      contract.focus.category || contract.focus.merchant || contract.focus.goal
      || semanticQueries.some((q) => q.filters.length > 0),
    ),
    dimension: semanticQueries.some((q) => q.group_by.length > 0),
  };
}

function topicContextText(base: string | null, topic: ResolverOutput | null): string | null {
  const lines: string[] = [];
  if (base?.trim()) lines.push(base.trim());
  if (topic?.clarification_required && topic.clarification_options.length) {
    lines.push(
      `TopicResolution=ambiguous; opções=${topic.clarification_options.slice(0, 3).join(" | ")}. ` +
      `Se a mensagem atual depender de contexto anterior, pergunte qual assunto o usuário quer retomar.`,
    );
  } else if (topic?.topic) {
    const t = topic.topic;
    lines.push(
      `Tópico durável relevante: assunto=${t.subject}; última_pergunta=${String(t.last_query ?? "").slice(0, 240)}; ` +
      `resumo=${String(t.summary ?? "").slice(0, 180) || "—"}; período=${t.period_from ?? "—"}..${t.period_to ?? "—"}.`,
    );
  }
  return lines.length ? lines.join("\n").slice(0, 7000) : null;
}

function subjectFromContract(contract: ConversationTurnContract): string {
  return contract.focus.goal
    ? `meta:${contract.focus.goal}`
    : contract.focus.category
      ? `categoria:${contract.focus.category}`
      : contract.focus.merchant
        ? `estabelecimento:${contract.focus.merchant}`
        : contract.mode === "write"
          ? `escrita:${contract.action?.action ?? "financeira"}`
          : contract.mode;
}

function suggestionsAllowed(userContext: string | null | undefined): boolean {
  const text = String(userContext ?? "");
  return !/"suggestion_frequency"\s*:\s*"low"/i.test(text)
    && !/sugest(?:ao|oes)[^\n]{0,20}=low/i.test(text);
}

// `nino_dialogue_state.v1`: estado estruturado da conversa, por turno. "shadow" só
// calcula e registra o que faria; "on" age. Sem nenhuma das chaves, nada muda.
type DialogueTurn = {
  mode: "shadow" | "on";
  catalog: DialogueGoal[];
  state: DialogueState;
  resolution: DialogueResolution;
};
const DIALOGUE_TURNS = new WeakMap<HandleTurnInput, DialogueTurn>();

async function dialogueStateMode(userId: string): Promise<"off" | "shadow" | "on"> {
  if (await isEnabled("conversation_state_v1", userId).catch(() => false)) return "on";
  if (await isEnabled("conversation_state_shadow_v1", userId).catch(() => false)) return "shadow";
  return "off";
}

function suggestionForSemantic(semantic: any, goalName: string | null = null): string | null {
  if (!semantic || semantic.status !== "executable") return null;
  const q = semantic.ir_v2?.queries?.[0];
  if (!q) return null;
  const group = q.group_by?.[0] ?? null;
  if (q.metric === "expense_amount" && q.operation === "rank" && group === "category") {
    return "Se quiser, eu abro a categoria que mais pesou e mostro os principais estabelecimentos.";
  }
  if (q.metric === "expense_amount" && q.operation === "rank" && group === "merchant") {
    return "Se quiser, eu separo isso por categoria ou comparo com o período anterior.";
  }
  if (q.metric === "expense_amount" && ["sum", "value"].includes(q.operation)) {
    return "Se quiser, eu comparo esse valor com o período anterior e mostro o que mais mudou.";
  }
  if (q.metric === "goal_progress") {
    // Com o estado estruturado ligado, a oferta nasce da ação: sempre diz qual meta.
    if (goalName) return goalNextStepOfferText(goalName);
    return "Se quiser, eu transformo esse progresso em um próximo passo objetivo para a meta.";
  }
  if (q.metric === "financial_health") {
    return "Posso transformar esse diagnóstico em um próximo passo prático para este mês.";
  }
  return null;
}

async function enqueueIfNeeded(sb: any, input: HandleTurnInput, body: string): Promise<void> {
  if (input.channel === "app" || !input.to_phone) return;
  await enqueueReply(sb, {
    user_id: input.user_id,
    conversation_id: input.conversation_id,
    to_phone: input.to_phone,
    body,
    idempotency_key: `run:${input.inbound_message_id}`,
    inbound_message_id: input.inbound_message_id,
    source: input.channel === "simulator" ? "simulator" : "whatsapp",
  });
}

/**
 * Rastreio do turno (`nino_turn_trace.v1`): o que a IA entendeu e por qual caminho,
 * guardado por mensagem e lido ao gravar o agent_runs. Só registra; não muda a resposta.
 */
const TURN_TRACES = new WeakMap<HandleTurnInput, TurnTraceState & { prompt: { chars: number; fingerprint: string } | null }>();

async function recordV2Run(args: {
  sb: any;
  input: HandleTurnInput;
  contract: ConversationTurnContract;
  started_at: number;
  tokens_in: number;
  tokens_out: number;
  llm_calls?: number;
  /** Soma do tempo das chamadas de IA do turno (interpretação, nova tentativa e composição). */
  llm_ms?: number;
  model?: string | null;
  provider?: string | null;
  path: HandleTurnResult["path"];
  tools?: string[];
  error?: string | null;
  diagnostics?: Record<string, unknown> | null;
  trace?: ReturnType<typeof turnTraceColumns> | null;
}): Promise<string | undefined> {
  try {
    const now = new Date().toISOString();
    const { data, error } = await args.sb.from("agent_runs").insert({
      user_id: args.input.user_id,
      conversation_id: args.input.conversation_id,
      prompt_version_id: null,
      model: args.model ?? BRAIN_MODEL,
      provider: args.provider ?? null,
      status: args.error ? "error" : "done",
      started_at: new Date(args.started_at).toISOString(),
      ended_at: now,
      channel: args.input.channel,
      path: args.path,
      capability: `brain:${args.contract.mode}`,
      tool_scope: args.tools ?? [],
      tools_used: args.tools ?? [],
      steps: args.tools?.length ?? 0,
      tokens_in: args.tokens_in,
      tokens_out: args.tokens_out,
      llm_calls: Math.max(0, Number(args.llm_calls ?? 0) || 0),
      // Custo estimado do turno (`nino_coverage_telemetry.v1`): turno sem chamada
      // de modelo custa zero; antes o campo ficava nulo em todo turno do Nino.
      estimated_cost_usd: Number(args.llm_calls ?? 0) > 0
        ? estimateCost(String(args.model ?? BRAIN_MODEL), args.tokens_in, args.tokens_out)
        : 0,
      latency_ms: Date.now() - args.started_at,
      // Tempo por etapa (antes só o runtime antigo gravava; as colunas ficavam vazias e não dava para ver onde ia o tempo).
      ...stageTimings(Date.now() - args.started_at, args.llm_ms),
      error_sanitized: args.error ?? null,
      error_masked: args.error ?? null,
      ...(args.trace?.columns ?? {}),
      context_layers: {
        ...runtimeContext(`conversation_brain:${args.contract.mode}`),
        ...(args.diagnostics ? { semantic_execution: args.diagnostics } : {}),
        ...(args.trace ? { turn_trace: args.trace.context } : {}),
      },
    }).select("id").maybeSingle();
    if (error) {
      console.error("[AgentCoreV2] agent_runs insert failed", JSON.stringify({
        code: String((error as any)?.code ?? ""),
        message: String((error as any)?.message ?? "").slice(0, 180),
        path: args.path,
      }));
      return undefined;
    }
    return (data as any)?.id as string | undefined;
  } catch (error) {
    console.error("[AgentCoreV2] agent_runs insert exception", String((error as Error)?.message ?? "").slice(0, 180));
    return undefined;
  }
}

async function finishV2(args: {
  sb: any;
  input: HandleTurnInput;
  contract: ConversationTurnContract;
  reply: string;
  reply_kind: HandleTurnResult["reply_kind"];
  path: HandleTurnResult["path"];
  started_at: number;
  tokens_in: number;
  tokens_out: number;
  llm_calls?: number;
  llm_ms?: number;
  model?: string | null;
  provider?: string | null;
  draft_id?: string;
  result?: unknown;
  session_id?: string;
  tools?: string[];
  tool_calls?: Array<{ tool_name: string; args?: any; result?: any; ok: boolean; error?: string | null; duration_ms?: number }>;
  error?: string | null;
  memory?: ConversationMemory | null;
  topic_repo?: TopicRepository | null;
  topic_resolution?: ResolverOutput | null;
  active_period?: { from: string; to: string; label?: string | null } | null;
  comparison_period?: { from: string; to: string } | null;
  diagnostics?: Record<string, unknown> | null;
}): Promise<HandleTurnResult> {
  const body = safeReply(args.reply, evidenceDataText(args.tool_calls, args.result));

  let nextReferences = args.memory?.references ?? [];
  if (args.contract.act === "repair") nextReferences = invalidateReferences(nextReferences);
  // `nino_goal_reference.v1`: metas viram referência e a oferta de próximo passo guarda a meta.
  const goalReference = await isEnabled("goal_reference_v1", args.input.user_id).catch(() => false);
  const activeGoal = goalReference
    ? activeGoalFromTurn({ focus_goal: args.contract.focus?.goal ?? null, tool_calls: args.tool_calls ?? [] })
    : null;
  const dialogue = DIALOGUE_TURNS.get(args.input) ?? null;
  const capturedReferences = captureReferenceObjects(args.tool_calls ?? [], new Date(), { include_goals: goalReference });
  if (capturedReferences.length) {
    nextReferences = [...nextReferences, ...capturedReferences].slice(-8);
  }

  const incidentalConversation = args.contract.mode === "converse"
    && args.contract.act === "conversational"
    && !args.contract.inherit_focus;
  let activeTopicId = args.topic_resolution?.topic_id
    ?? (args.contract.act === "topic_switch" ? null : args.memory?.active_topic_id ?? null);
  const shouldPersistTopic = !!args.topic_repo
    && !args.topic_resolution?.clarification_required
    && !incidentalConversation;
  if (shouldPersistTopic && args.topic_repo) {
    const subject = subjectFromContract(args.contract);
    if (activeTopicId) {
      await args.topic_repo.touch(activeTopicId, {
        subject,
        last_query: String(args.contract.canonical_request ?? args.input.text).slice(0, 600),
        status: args.reply_kind === "question" ? "clarifying" : "answered",
        keywords: keywordsOf(String(args.contract.canonical_request ?? args.input.text)),
        period_from: args.active_period?.from ?? null,
        period_to: args.active_period?.to ?? null,
      } as any).catch(() => undefined);
    } else {
      const opened = await args.topic_repo.open({
        subject,
        title: String(args.contract.canonical_request ?? args.input.text).slice(0, 80),
        last_query: String(args.contract.canonical_request ?? args.input.text).slice(0, 600),
        keywords: keywordsOf(String(args.contract.canonical_request ?? args.input.text)),
        period: args.active_period ? { from: args.active_period.from, to: args.active_period.to } : null,
      }).catch(() => null);
      activeTopicId = opened?.id ?? null;
    }
    if (activeTopicId && args.input.inbound_message_id) {
      await args.topic_repo.linkMessage({
        topic_id: activeTopicId,
        message_id: args.input.inbound_message_id,
        direction: "inbound",
        surface: args.input.channel,
      }).catch(() => undefined);
    }
  }

  // `nino_dialogue_state.v1`: o próximo estado estruturado sai do que o turno de fato fez.
  let nextDialogue: DialogueState | null = null;
  if (dialogue) {
    const now = new Date();
    const turnGoalName = activeGoalFromTurn({ focus_goal: args.contract.focus?.goal ?? null, tool_calls: args.tool_calls ?? [] });
    const offerGoal = detectContinuationOffer(body, now, { goal_reference: true, active_goal: turnGoalName });
    nextDialogue = nextDialogueState({
      prev: dialogue.state,
      now,
      resolution: dialogue.mode === "on" ? dialogue.resolution : null,
      turn_goal: turnGoalName
        ? catalogGoal(turnGoalName, dialogue.catalog)
        : turnGoalFallback({ focus_category: args.contract.focus?.category ?? null, text: args.input.text, catalog: dialogue.catalog }),
      served_next_step_goal: servedNextStepGoal(args.tool_calls ?? []),
      // A meta da oferta vem do estado (meta do turno) ou da própria frase; sem nenhuma, a
      // oferta fica guardada sem meta e o "sim" pergunta qual, em vez de escolher uma.
      offer: offerGoal?.action_type === "goal_next_step" && String(offerGoal.requested_operation.subject ?? "").trim()
        ? { goal: String(offerGoal.requested_operation.subject).trim() }
        : offerGoalFromReply(body, dialogue.catalog),
      reply: body,
      reply_kind: args.reply_kind,
      catalog: dialogue.catalog,
      incidental: incidentalConversation,
      topic_switch: args.contract.act === "topic_switch",
    });
  }

  if (args.session_id) {
    const inherit = args.contract.inherit_focus;
    const awaiting = args.contract.mode === "clarify"
      ? { kind: "brain_clarification" as const, asked_at: new Date().toISOString() }
      : detectExpectation(body);
    await saveConversationMemory(args.sb, args.session_id, {
      current_topic: incidentalConversation
        ? args.memory?.current_topic ?? null
        : subjectFromContract(args.contract),
      active_topic_id: incidentalConversation
        ? args.memory?.active_topic_id ?? null
        : activeTopicId,
      previous_intent: incidentalConversation
        ? args.memory?.previous_intent ?? null
        : args.contract.mode,
      active_category: incidentalConversation
        ? args.memory?.active_category ?? null
        : args.contract.focus.category ?? (inherit ? args.memory?.active_category ?? null : null),
      active_merchant: incidentalConversation
        ? args.memory?.active_merchant ?? null
        : args.contract.focus.merchant ?? (inherit ? args.memory?.active_merchant ?? null : null),
      active_period: incidentalConversation
        ? args.memory?.active_period ?? null
        : args.active_period ?? (inherit ? args.memory?.active_period ?? null : null),
      comparison_period: incidentalConversation
        ? args.memory?.comparison_period ?? null
        : args.comparison_period ?? (inherit ? args.memory?.comparison_period ?? null : null),
      pending_slots: args.reply_kind === "question" ? ["brain_clarification"] : [],
      awaiting: args.reply_kind === "question" && !awaiting
        ? { kind: "brain_clarification" as const, asked_at: new Date().toISOString() }
        : awaiting,
      pending_conversation_action: detectContinuationOffer(body, new Date(), { goal_reference: goalReference, active_goal: activeGoal })
        ?? (incidentalConversation ? args.memory?.pending_conversation_action ?? null : null),
      conversation_summary: incidentalConversation
        ? args.memory?.conversation_summary ?? null
        : String(args.contract.canonical_request ?? args.input.text).slice(0, 500),
      references: nextReferences,
      ...(nextDialogue ? { dialogue_state: nextDialogue } : {}),
    }).catch(() => null);
  }

  await enqueueIfNeeded(args.sb, args.input, body);
  const turnTrace = TURN_TRACES.get(args.input) ?? null;
  const trace = turnTraceColumns({
    trace: turnTrace,
    served: args.contract,
    reply_kind: args.reply_kind,
    model: args.model,
    path: args.path,
    tool_calls: args.tool_calls,
    prompt: turnTrace?.prompt ?? null,
  });
  const run_id = await recordV2Run({
    sb: args.sb, input: args.input, contract: args.contract,
    started_at: args.started_at, tokens_in: args.tokens_in, tokens_out: args.tokens_out,
    llm_calls: args.llm_calls, llm_ms: args.llm_ms,
    model: args.model, provider: args.provider, path: args.path,
    tools: args.tools, error: args.error,
    diagnostics: dialogue
      ? { ...(args.diagnostics ?? {}), dialogue_state: { mode: dialogue.mode, ...dialogueTrace(dialogue.state, dialogue.resolution) } }
      : args.diagnostics,
    trace,
  });

  await learnFromTurn(args.sb, {
    user_id: args.input.user_id,
    intent: `brain:${args.contract.mode}`,
    policy_decision: args.contract.act,
    reply_kind: String(args.reply_kind ?? "info"),
    tool_calls: args.tool_calls ?? (args.tools ?? []).map((tool_name) => ({ tool_name, ok: !args.error })),
    user_text: args.input.text,
  }).catch(() => undefined);

  return {
    reply: body,
    reply_kind: args.reply_kind,
    path: args.path,
    draft_id: args.draft_id,
    result: args.result,
    run_id,
    session_id: args.session_id,
    // Evidência EXATA executada neste turno: o gráfico e o follow-up usam estes
    // resultados, nunca uma reconstrução a partir da memória.
    executed_calls: (args.tool_calls ?? [])
      .filter((call) => call.ok && call.result != null)
      .map((call) => ({ tool_name: call.tool_name, args: call.args ?? {}, result: call.result, ok: true })),
    attempted_calls: (args.tool_calls ?? [])
      .map((call) => ({ tool_name: call.tool_name, args: call.args ?? {}, ok: call.ok, error: call.error ?? null })),
  };
}

export async function handleTurnV2(input: HandleTurnInput): Promise<HandleTurnResult> {
  // V3 é a única autoridade de linguagem. O runtime antigo só atende os atalhos
  // determinísticos abaixo (confirmação pendente, notificação bancária/lote e
  // registro rápido) — nunca mais por falha de leitura de flag.
  const v3AuthorityEnabled = true;
  const sb = service();
  const started = Date.now();

  if (input.channel !== "app") {
    const { data: existing } = await sb.from("outbound_messages")
      .select("body").eq("inbound_message_id", input.inbound_message_id).maybeSingle();
    if (existing?.body) {
      return { reply: String(existing.body), reply_kind: "info", path: "deterministic_fallback" };
    }
  }

  const pending = await findPending(sb, input.conversation_id, input.user_id).catch(() => null);
  const confirmationAct = classifyConfirmationAct(input.text);
  // Resposta ao rascunho de um aviso ("já paguei essa parcela"): o fast path de confirmação resolve (ProposalFollowUp).
  // Sem esta rota a frase seguia aqui como pedido novo, sem o rascunho, e as duas leituras divergiam.
  const proposalFollowUp = pending && confirmationAct === "unrelated"
    ? (await proposalFollowUpOf(sb, { user_id: input.user_id, conversation_id: input.conversation_id, text: input.text })
      .catch(() => ({ kind: "unrelated" as const }))).kind
    : "unrelated";
  if (pending && (confirmationAct === "confirm" || confirmationAct === "cancel" || confirmationAct === "ambiguous" || proposalFollowUp !== "unrelated")) {
    return await handleLegacyTurn(input);
  }
  // "Na verdade foi 45" com um rascunho de lançamento vivo: o caminho de confirmação corrige o valor em código. Sem
  // isso o interpretador divergia, nada mudava e o "sim" seguinte gravava o valor ANTIGO.
  if (pending?.kind === "transaction" && parseAmountCorrection(input.text) != null) {
    return await handleLegacyTurn(input);
  }

  if (pending && normalizeShort(input.text) === "quero") {
    const outcome = await confirmAndBuildReceipt(sb, pending, {
      source_message_id: input.inbound_message_id ?? null,
    });
    const contract = normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2", act: "answer", mode: "converse",
      domain: "conversation",
      canonical_request: null, inherit_focus: true,
      focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
      action: null,
      direct_reply: "Confirmação resolvida pelo estado financeiro pendente.",
      clarification_question: null,
      resolution: {
        intent: "resolved", reference: "not_applicable", time: "not_applicable",
        entity: "not_applicable", action: "not_applicable",
      },
      reference: null,
      advisory_kind: null,
    })!;
    return await finishV2({
      sb, input, contract, reply: outcome.reply,
      reply_kind: outcome.ok ? "receipt" : "info",
      path: "deterministic_tool", started_at: started,
      tokens_in: 0, tokens_out: 0,
      result: outcome.execution?.result ?? null,
      tools: ["confirm_pending_action"], error: outcome.ok ? null : outcome.error,
    });
  }

  const bank = parseBankNotification(input.text);
  if (bank.draftable || looksLikeBulkOrDocument(input.text)) return await handleLegacyTurn(input);

  const fastLogToken = await loadFastLogToken(sb, input.user_id).catch(() => DEFAULT_FAST_LOG_TOKEN);
  if (detectFastLog(input.text, fastLogToken).triggered || classifyBenefitMessage(input.text)) return await handleLegacyTurn(input);

  const session = await resolveSession(sb, {
    user_id: input.user_id,
    channel: input.channel,
    conversation_id: input.conversation_id,
  }).catch(() => null as any);
  const session_id = session?.id as string | undefined;

  // Leitura canônica fora do Financial ActionIR (evolução dos hábitos): o
  // veredito sai do mesmo motor da página Emocional; a LLM não conclui nada.
  const canonicalRead = resolveV2DeterministicReadCapability(input.text);
  if (canonicalRead) {
    const readTurn = await executeDeterministicCapability(sb, {
      user_id: input.user_id,
      conversation_id: input.conversation_id,
      user_text: input.text,
      capability: canonicalRead,
    }).catch(() => null);
    const okCall = (readTurn?.toolCalls ?? []).find((call: any) => call.ok === true);
    if (readTurn?.reply && okCall) {
      const readContract = normalizeConversationTurnContract({
        version: "conversation_turn_contract.v2", act: "new_request", mode: "converse",
        domain: "conversation",
        canonical_request: null, inherit_focus: false,
        focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
        action: null,
        direct_reply: "Leitura canônica de evolução dos hábitos.",
        clarification_question: null,
        resolution: {
          intent: "resolved", reference: "not_applicable", time: "not_applicable",
          entity: "not_applicable", action: "not_applicable",
        },
        reference: null,
        advisory_kind: null,
      })!;
      return await finishV2({
        sb, input, contract: readContract, reply: readTurn.reply,
        reply_kind: "info", path: "deterministic_tool", started_at: started,
        tokens_in: 0, tokens_out: 0, session_id,
        result: (okCall as any).result ?? null,
        tools: [String(canonicalRead.required_tool)],
        tool_calls: (readTurn.toolCalls ?? []).map((call: any) => ({ tool_name: call.tool_name, args: call.args, result: call.result, ok: call.ok, duration_ms: callDurationMs(call) })),
      });
    }
  }

  const threadsEnabled = await isEnabled("conversation_threads_v1", input.user_id).catch(() => false);
  const topicRepo = threadsEnabled
    ? createTopicRepository({ sb, user_id: input.user_id, conversation_id: input.conversation_id })
    : null;

  const [loadedHistory, rawMemory, workflow, brainMemory, recentTopics, quotedTopic] = await Promise.all([
    loadHistory(sb, input.conversation_id, { limit: 16, excludeMessageId: input.inbound_message_id }).catch(() => []),
    loadConversationMemory(sb, session_id ?? null).catch(() => null),
    loadWorkflow(sb, { user_id: input.user_id, conversation_id: input.conversation_id }).catch(() => null),
    loadBrainMemory(sb, input.user_id).catch(() => ({ context: null, facts: [] as MemoryFact[] })),
    topicRepo ? topicRepo.listRecent(12).catch(() => []) : Promise.resolve([]),
    topicRepo && input.reply_context?.quoted_message_id
      ? topicRepo.findByMessageId(input.reply_context.quoted_message_id).catch(() => null)
      : Promise.resolve(null),
  ]);
  const durableUserContext = brainMemory.context;
  const memoryFacts = brainMemory.facts;
  const history = input.channel === "app"
    ? loadedHistory
    : withoutCurrentTurn(loadedHistory, input.text);
  // O recorte da memória (categoria/estabelecimento) só vale se a conversa atual ainda o cita: a memória é
  // por pessoa e sobrevive a conversas e dias ("e em agosto?" herdava a categoria de outra conversa).
  const scopedMemory = rawMemory
    ? withoutStaleScope({ ...rawMemory, references: advanceReferences(rawMemory.references ?? []) }, history)
    : rawMemory;
  // O rascunho aberto (ex.: "responda sim" do lembrete da parcela) é o assunto vivo da conversa.
  const draftReference = await openDraftReference(sb, input.user_id, pending).catch(() => null);
  const memory = draftReference && scopedMemory
    ? { ...scopedMemory, references: withOpenDraftReference(scopedMemory.references, draftReference) }
    : draftReference
      ? ({ references: [draftReference] } as unknown as typeof scopedMemory)
      : scopedMemory;

  // `nino_dialogue_state.v1`: resolve o que está aberto na conversa (oferta, pergunta,
  // meta ativa) ANTES de qualquer interpretação. Em "shadow" só registra.
  const dialogueMode = await dialogueStateMode(input.user_id);
  let dialogue: DialogueTurn | null = null;
  if (dialogueMode !== "off") {
    const catalog = await loadGoalCatalog(sb, input.user_id).catch(() => [] as DialogueGoal[]);
    const state = normalizeDialogueState(memory?.dialogue_state);
    const resolution = resolveDialogueTurn({ text: input.text, state, catalog, hasPendingWrite: !!pending });
    dialogue = { mode: dialogueMode, catalog, state, resolution };
    DIALOGUE_TURNS.set(input, dialogue);
  }
  const dialogueContract = dialogue?.mode === "on" && dialogue.resolution.type === "execute"
    ? goalNextStepContract(dialogue.resolution.action.goal.name)
    : null;

  const goalReferenceEnabled = dialogueMode === "on"
    || await isEnabled("goal_reference_v1", input.user_id).catch(() => false);
  const continuation = dialogueContract
    ? { continue: false, prompt: null, action: null, reason: "dialogue_state" }
    : resolveContinuation({
      text: input.text,
      action: memory?.pending_conversation_action ?? null,
      hasPendingWrite: !!pending,
    });
  const brainText = dialogueContract?.canonical_request
    ? String(dialogueContract.canonical_request)
    : continuation.continue && continuation.prompt ? continuation.prompt : input.text;
  if ((continuation.continue || dialogueContract) && session_id) {
    await saveConversationMemory(sb, session_id, { pending_conversation_action: null }).catch(() => null);
  }

  // Sem meta conhecida para um pedido de próximo passo, o Nino pergunta qual meta, com as
  // metas reais da pessoa. A resposta de uma palavra completa o pedido no turno seguinte.
  if (dialogue?.mode === "on" && dialogue.resolution.type === "ask_goal") {
    const question = askGoalQuestion(dialogue.resolution.options);
    const askContract = normalizeConversationTurnContract({
      version: "conversation_turn_contract.v2", act: "new_request", mode: "clarify",
      domain: "advisory", canonical_request: "Qual meta?", inherit_focus: false,
      focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
      action: null, direct_reply: null, clarification_question: question,
      resolution: { intent: "ambiguous", reference: "not_applicable", time: "not_applicable", entity: "ambiguous", action: "not_applicable" },
      reference: null, advisory_kind: "goal_strategy",
    }) ?? runtimeFailureContract(question);
    return await finishV2({
      sb, input, contract: askContract, reply: question, reply_kind: "question",
      path: "deterministic_tool", started_at: started, tokens_in: 0, tokens_out: 0, session_id,
      model: "deterministic:dialogue_state:ask_goal", memory,
    });
  }

  const topicResolution = topicRepo
    ? resolveConversation({
      text: brainText,
      quoted_message_id: input.reply_context?.quoted_message_id ?? null,
      quoted_topic: quotedTopic,
      has_pending_confirmation: !!pending,
      awaiting_answer: Boolean(memory?.awaiting),
      active_topic_id: memory?.active_topic_id ?? null,
      topics: recentTopics,
    })
    : null;
  const userContext = topicContextText(durableUserContext, topicResolution);

  // Último aviso do Nino, se foi a última coisa que ele disse: é o assunto de um seguimento curto.
  const recentProactive = await loadRecentProactive(sb, input.user_id).catch(() => null);

  // investment_contribution.v1 — "quero direcionar 1.500 para investimento" (inclusive em resposta ao aviso de
  // fechamento do mês) vira um aporte com confirmação. Antes não havia caminho e o Nino perguntava "gasto ou
  // recebimento?" (incidente de 02/12/2026). Nunca por cima de outra pendência; mover dinheiro sempre pede "sim".
  if (!pending && await isEnabled("investment_contribution_v1", input.user_id).catch(() => false)) {
    const investments = await loadInvestmentChoices(sb, input.user_id).catch(() => []);
    const lastNino = [...history].reverse().find((turn) => turn.role === "assistant")?.content ?? "";
    // A pergunta "em qual investimento?" também fica na memória da conversa (30 min), porque nem todo canal guarda a
    // mensagem de saída no histórico (na simulação de 02/12 a resposta "Tesouro Selic" chegou sem contexto).
    const ask = memory?.investment_ask ?? null;
    const askFresh = ask && Date.now() - Date.parse(ask.asked_at) < 30 * 60_000;
    const askText = askFresh ? `${ASK_WHICH_MARKER} R$ ${String(ask.amount).replace(".", ",")}?` : "";
    const intent = detectInvestmentContribution({
      text: input.text,
      previousNinoText: [recentProactive?.body ?? "", lastNino, askText].join("\n"),
      investments,
    });
    if (intent?.amount) {
      const value = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(intent.amount);
      let reply: string;
      let toolCalls: Array<{ tool_name: string; args?: any; result?: any; ok: boolean; error?: string | null }> = [];
      if (session_id) {
        await saveConversationMemory(sb, session_id, { investment_ask: intent.investment ? null : { amount: intent.amount, asked_at: new Date().toISOString() } }).catch(() => null);
      }
      if (!intent.investment) {
        reply = [`${ASK_WHICH_MARKER} *${value}*?`, "", ...investments.slice(0, 8).map((inv) => `• ${inv.name}`), "", "Responda com o nome do investimento."].join("\n");
      } else {
        const draft = await create_investment_contribution_draft(
          { sb, user_id: input.user_id, conversation_id: input.conversation_id, user_text: input.text },
          { amount: intent.amount, investment_id: intent.investment.id, investment_name: intent.investment.name },
        );
        toolCalls = [{ tool_name: "create_investment_contribution_draft", args: { amount: intent.amount, investment: intent.investment.name }, result: draft.ok ? draft.result : null, ok: draft.ok, error: draft.ok ? null : draft.error }];
        reply = draft.ok
          ? `💸 Vou registrar um aporte de *${value}* em *${intent.investment.name}*, saindo de *${draft.result.account}*, em ${String(draft.result.occurred_at).split("-").reverse().join("/")}.\n\nConfirma? Responda *sim* ou *não*.`
          : draft.error === "account_required"
          ? "Você tem mais de uma conta: de qual delas sai o aporte?"
          : "Não consegui preparar o aporte agora. Pode tentar de novo em instantes?";
      }
      const investmentContract = normalizeConversationTurnContract({
        version: "conversation_turn_contract.v2", act: "new_request", mode: "converse",
        domain: "conversation", canonical_request: null, inherit_focus: false,
        focus: { category: null, merchant: null, goal: null, period_expression: null, period_expressions: [] },
        action: null, direct_reply: "Aporte em investimento com confirmação.", clarification_question: null,
        resolution: { intent: "resolved", reference: "not_applicable", time: "not_applicable", entity: "not_applicable", action: "not_applicable" },
        reference: null, advisory_kind: null,
      })!;
      return await finishV2({
        sb, input, contract: investmentContract, reply,
        reply_kind: intent.investment ? "draft" : "question",
        path: "deterministic_tool", started_at: started, tokens_in: 0, tokens_out: 0, session_id,
        tools: toolCalls.map((call) => call.tool_name), tool_calls: toolCalls,
        draft_id: (toolCalls[0]?.result as any)?.draft_id,
      });
    }
  }

  const v3FirstEnabled = v3AuthorityEnabled
    && await isEnabled("v3_first_authority_v1", input.user_id).catch(() => false);

  // Closed financial grammar and evidence-backed follow-ups use one strict,
  // fail-closed deterministic authority. Everything else reaches V3. This
  // prevents provider capacity from breaking turns whose meaning is already
  // fully represented by owned state (confirmation-gated writes, exact reads,
  // charts and follow-ups over persisted evidence).
  //
  // Under `v3_first_authority_v1` the order follows the architecture contract:
  // V3 is the only language authority during healthy operation and the closed
  // compiler is consulted exclusively as provider-failure recovery below.
  // `nino_goal_reference.v1`: aceite de "próximo passo para a meta" com a meta já no estado é
  // um evento estruturado (contrato fechado). Executa direto sobre a meta guardada, sem
  // reinterpretar a frase (incidente de 15/12/2026: "Faça isso" virou "qual meta?" e depois outra meta).
  const structuredGoalContract = dialogueContract ?? (goalReferenceEnabled && continuation.continue
    && continuation.action?.action_type === "goal_next_step"
    ? structuredContinuationContract(continuation.action, memory)
    : null);
  const groundedFollowupContract = v3AuthorityEnabled
    ? (structuredGoalContract ?? (v3FirstEnabled ? null : compileDeterministicConversationTurn({ text: brainText, memory })))
    : (structuredGoalContract ?? resolveGroundedComparisonFollowup(brainText, memory));
  const narrowContract = v3AuthorityEnabled
    ? groundedFollowupContract
    : (groundedFollowupContract ?? resolveNarrowDeterministicTurn(brainText));
  // Mesma chamada do interpretador, usada só nas novas tentativas (`nino_self_repair.v1`).
  const interpretTurn = (extra: { repair_hint?: string | null } = {}) => interpretConversationTurn({
    text: brainText,
    history,
    memory,
    workflow,
    user_context: userContext,
    recent_proactive: proactiveContextBlock(recentProactive),
    ...extra,
    // Sem modelo explícito: o interpretador semântico usa NINO_SEMANTIC_PRIMARY_MODEL
    // (benchmark real: qwen3.6-27b). Fixar aqui sobrescrevia a configuração.
    model: null,
    sb,
    user_id: input.user_id,
    run_id: null,
    channel: input.channel,
  } as any) as Promise<any>;
  let brain: {
    contract: CanonicalConversationTurnContract | null;
    telemetry: {
      model: string; provider: string | null; llm_calls: number; tokens_in: number; tokens_out: number;
      latency_ms: number; ok: boolean; error: string | null;
    };
    additional_contracts?: CanonicalConversationTurnContract[];
  } = narrowContract
    ? {
      contract: narrowContract,
      telemetry: {
        model: dialogueContract && dialogue?.resolution.type === "execute"
          ? `deterministic:dialogue_state:${dialogue.resolution.source}`
          : structuredGoalContract
          ? "deterministic:structured_continuation:goal_next_step"
          : v3AuthorityEnabled
          ? "deterministic:closed_contract"
          : groundedFollowupContract ? "deterministic:grounded_comparison_followup" : "deterministic",
        provider: null,
        llm_calls: 0,
        tokens_in: 0,
        tokens_out: 0,
        latency_ms: 0,
        ok: true,
        error: null,
      },
    }
    : await interpretConversationTurn({
      text: brainText,
      history,
      memory,
      workflow,
      user_context: userContext,
      recent_proactive: proactiveContextBlock(recentProactive),
      // Sem modelo explícito: o interpretador semântico usa NINO_SEMANTIC_PRIMARY_MODEL
      // (benchmark real: qwen3.6-27b). Fixar aqui sobrescrevia a configuração.
      model: null,
      sb,
      user_id: input.user_id,
      run_id: null,
      channel: input.channel,
    }) as any;

  // V3 remains the sole semantic authority during healthy operation. If both
  // model tiers fail at the provider/structured-output boundary, recover only
  // closed, fail-safe contracts already covered by the deterministic compiler.
  // This prevents a transient 400/429 from turning an unequivocal read or a
  // confirmation-gated write into "não consegui processar". Ambiguous language
  // still returns null from the compiler and keeps the honest technical reply.
  // (Only reachable when the compiler did not already run before V3.)
  // Falha transitória do provedor (ex.: structured_call_gateway_400): uma nova tentativa idêntica antes
  // de qualquer recuperação. Só quando não houve contrato.
  let interpreterRetried = false;
  if (!narrowContract && !brain.contract && brain.telemetry.ok === false && isTransientInterpreterFailure(brain.telemetry.error)) {
    interpreterRetried = true;
    const second = await interpretTurn({ repair_hint: contractRepairHint(brain.telemetry.error) }).catch(() => null);
    if (second?.contract) {
      brain = {
        ...second,
        telemetry: {
          ...second.telemetry,
          llm_calls: Number(brain.telemetry.llm_calls ?? 0) + Number(second.telemetry?.llm_calls ?? 0),
          tokens_in: Number(brain.telemetry.tokens_in ?? 0) + Number(second.telemetry?.tokens_in ?? 0),
          tokens_out: Number(brain.telemetry.tokens_out ?? 0) + Number(second.telemetry?.tokens_out ?? 0),
          latency_ms: Number(brain.telemetry.latency_ms ?? 0) + Number(second.telemetry?.latency_ms ?? 0),
        },
      };
    }
  }
  let semanticProviderRecovery: string | null = null;
  const providerFailure = isProviderCapacityFailure(brain.telemetry.error)
    || isProviderStructuredFailure(brain.telemetry.error)
    || /semantic_interpreter_v3_(?:contract_invalid|json_invalid)/.test(String(brain.telemetry.error ?? ""));
  if (v3AuthorityEnabled && v3FirstEnabled && !narrowContract && brain.telemetry.ok === false && providerFailure) {
    const recovered = compileDeterministicConversationTurn({ text: brainText, memory });
    if (recovered) {
      semanticProviderRecovery = String(brain.telemetry.error ?? "semantic_authority_unavailable").slice(0, 220);
      brain = {
        contract: recovered,
        telemetry: {
          ...brain.telemetry,
          model: `deterministic:provider_recovery:${brain.telemetry.model}`.slice(0, 180),
          ok: true,
        },
      };
    }
  }
  // A pessoa vai receber o "não consegui processar" técnico: o turno falhou, mesmo com mensagem enviada.
  // Antes ele era gravado como "done" sem erro, e os painéis e o alerta de erros não viam essas falhas.
  const semanticTechnicalFailure = !narrowContract && !semanticProviderRecovery
    && brain.telemetry.ok === false
    && brain.contract?.direct_reply === TECHNICAL_FALLBACK_REPLY
    ? `semantic_unavailable:${String(brain.telemetry.error ?? "unknown")}`.slice(0, 300)
    : null;
  const semanticResolutionPath: HandleTurnResult["path"] = narrowContract || semanticProviderRecovery
    ? "deterministic_tool"
    : "llm";

  TURN_TRACES.set(input, {
    requested: brain.contract,
    route: narrowContract ? (brain.telemetry.model ?? null) : `interpreter:${brain.telemetry.model ?? "unknown"}`,
    interpreter_called: !narrowContract,
    notes: [
      ...(interpreterRetried ? ["interpreter_retry" as const] : []),
      ...(semanticProviderRecovery ? ["provider_recovery" as const] : []),
      ...(brain.contract ? [] : ["no_contract" as const]),
    ],
    prompt: narrowContract ? null : semanticInterpreterV3PromptInfo(await interpreterPromptVariant(input.user_id)),
  });

  if (!brain.contract) {
    const reply = "Não consegui interpretar essa mensagem com segurança. Pode reformular o pedido em uma frase?";
    const failureContract = runtimeFailureContract(reply);
    return await finishV2({
      sb, input, contract: failureContract, reply, reply_kind: "question",
      path: "deterministic_fallback", started_at: started,
      tokens_in: brain.telemetry.tokens_in, tokens_out: brain.telemetry.tokens_out,
      llm_calls: brain.telemetry.llm_calls,
      model: brain.telemetry.model, provider: brain.telemetry.provider,
      error: brain.telemetry.error ?? "conversation_brain_contract_unavailable",
      session_id, memory, topic_repo: topicRepo, topic_resolution: topicResolution,
    });
  }
  let contract: CanonicalConversationTurnContract = applyImplicitPeriodToClarification(
    brain.contract,
    brainText,
  );
  if (goalReferenceEnabled && contract.reference?.target === "goal") {
    const catalog = dialogue?.catalog ?? await loadGoalCatalog(sb, input.user_id).catch(() => [] as DialogueGoal[]);
    const named = namedGoalReferenceContract(contract, catalog);
    if (named) {
      contract = named;
      TURN_TRACES.get(input)?.notes.push("named_goal_reference");
    }
  }
  // "Meta" no pedido normalizado + leitura de gasto da categoria que é o nome de uma meta: lê a meta.
  if (goalReferenceEnabled && contract.mode === "read") {
    const catalog = dialogue?.catalog ?? await loadGoalCatalog(sb, input.user_id).catch(() => [] as DialogueGoal[]);
    const asGoal = goalReadFromMetaMention(contract, catalog);
    if (asGoal) {
      contract = asGoal;
      TURN_TRACES.get(input)?.notes.push("goal_meta_read");
    }
  }
  // Próximo passo GERAL pedido com o nome de uma meta da pessoa: a resposta tem de ser
  // sobre essa meta (rodada de 16/12: "próximo passo pra meta de apartamento" respondeu Mercado).
  // O intérprete às vezes classifica o mesmo pedido como "decisão" (rodada de 16/12, M01 com erros de
  // digitação: a resposta foi sobre a Reserva); o pedido normalizado diz "próximo passo" e decide.
  const nextStepAsked = contract.advisory_kind === "next_best_action"
    || (contract.advisory_kind === "decision" && asksPlainNextStep(String(contract.canonical_request ?? "")));
  if (goalReferenceEnabled && nextStepAsked && contract.focus?.goal) {
    const catalog = dialogue?.catalog ?? await loadGoalCatalog(sb, input.user_id).catch(() => [] as DialogueGoal[]);
    const named = goalsNamedIn(String(contract.focus.goal), catalog);
    const specific = named.length === 1 ? goalNextStepContract(named[0].name) : null;
    if (specific) {
      contract = specific;
      TURN_TRACES.get(input)?.notes.push("named_goal_next_step");
    }
  }

  const groundedTurn = groundTurnContract(contract, memory);
  // O contrato que segue para a execução é o que a checagem de referência entregou (ela pode tirar
  // uma referência genérica, como "minha meta", e o filtro que veio com ela).
  if (groundedTurn.ok) contract = groundedTurn.turn;
  if (!groundedTurn.ok) {
    TURN_TRACES.get(input)?.notes.push("grounding_clarify");
    return await finishV2({
      sb, input, contract,
      reply: groundedTurn.clarification ?? "Pode me dizer a que você está se referindo?",
      reply_kind: "question", path: "deterministic_fallback", started_at: started,
      tokens_in: brain.telemetry.tokens_in, tokens_out: brain.telemetry.tokens_out,
      llm_calls: brain.telemetry.llm_calls,
      model: brain.telemetry.model, provider: brain.telemetry.provider,
      session_id, memory, topic_repo: topicRepo, topic_resolution: topicResolution,
    });
  }

  const [composerEnabled, memoryEnabled, advisorEnabled, memoryLayersEnabled] = await Promise.all([
    isEnabled("conversational_composer_v1", input.user_id).catch(() => false),
    isEnabled("relationship_memory_v1", input.user_id).catch(() => false),
    isEnabled("advisor_reasoning_v1", input.user_id).catch(() => false),
    isEnabled("memory_v2", input.user_id).catch(() => false),
  ]);
  // memory_layers.v1 (C3): o compositor recebe o PERFIL curto (≤ 600) em toda resposta e só os episódios do assunto,
  // em vez do JSON de até 3.500 caracteres. O cérebro continua recebendo o JSON (preferências estruturadas).
  const relationshipContext = memoryLayersEnabled
    ? buildRelationshipContext(memoryFacts, input.text, new Date())
    : durableUserContext;

  const evidenceCache = createTurnEvidenceCache();
  const ctx: ContractExecutionContext = {
    sb, input, brainText, memory, groundedReference: groundedTurn.reference,
    semanticResolutionPath, brainOk: brain.telemetry.ok !== false, fromClosedCompiler: !!narrowContract || !!semanticProviderRecovery,
    durableUserContext, session_id, evidenceCache, advisorEnabled, recentProactive,
    goalReferenceEnabled,
  };

  const steps: CanonicalConversationTurnContract[] = [contract, ...(brain.additional_contracts ?? [])];
  const executions: TurnExecution[] = [];
  const selfRepair: {
    attempted: boolean; accepted: boolean; reason: string | null; second_error: string | null;
    llm_calls: number; tokens_in: number; tokens_out: number;
  } = { attempted: false, accepted: false, reason: null, second_error: null, llm_calls: 0, tokens_in: 0, tokens_out: 0 };
  for (const [index, step] of steps.entries()) {
    const stepContract = index === 0 ? step : applyImplicitPeriodToClarification(step, brainText);
    if (index > 0) {
      const groundedStep = groundTurnContract(stepContract, memory);
      if (!groundedStep.ok) {
        executions.push({
          contract: stepContract, reply: groundedStep.clarification ?? "Pode me dizer a que você está se referindo?",
          reply_kind: "question", path: "deterministic_fallback", compose_kind: null, evidence: [],
        });
        break;
      }
      executions.push(await executeContract({ ...ctx, groundedReference: groundedStep.reference }, stepContract));
    } else {
      let execution = await executeContract(ctx, stepContract);
      // Segunda tentativa limitada (`nino_self_repair.v1`): só leitura de plano único que falhou por
      // não ter motor / não confirmar o pedido. A nova leitura passa pelos mesmos gates; se também
      // falhar, a pessoa recebe o resultado da primeira.
      if (steps.length === 1 && !selfRepair.attempted && isRepairableFailure(execution)) {
        selfRepair.attempted = true;
        selfRepair.reason = String(execution.error ?? "").slice(0, 120);
        try {
          const retry = await interpretTurn({ repair_hint: selfRepairHint(String(execution.error ?? "")) });
          const retryContract = retry?.contract && !retry.additional_contracts?.length
            ? applyImplicitPeriodToClarification(retry.contract, brainText)
            : null;
          selfRepair.llm_calls = Number(retry?.telemetry?.llm_calls ?? 0);
          selfRepair.tokens_in = Number(retry?.telemetry?.tokens_in ?? 0);
          selfRepair.tokens_out = Number(retry?.telemetry?.tokens_out ?? 0);
          if (retryContract && retryContract.mode !== "write") {
            const second = await executeContract(ctx, retryContract);
            selfRepair.second_error = second.error ? String(second.error).slice(0, 120) : null;
            // Aceita só execução sem erro. Conversa honesta (recusa útil) também conta, desde que não seja erro.
            if (!second.error && second.reply_kind !== "question") {
              execution = second;
              selfRepair.accepted = true;
            }
          }
        } catch (error) {
          selfRepair.second_error = String((error as Error)?.message ?? error).slice(0, 120);
        }
      }
      executions.push(execution);
    }
    // A clarification stops the plan: the remaining steps depend on the answer.
    if (executions[executions.length - 1].reply_kind === "question") break;
  }

  const merged = mergeExecutions(executions);

  // ---- Conversational composition (voice) ---------------------------------
  let composition: ComposeResult | null = null;
  let finalReply = merged.reply;
  const composeKind = merged.compose_kind;
  if (composerEnabled && composeKind && merged.composable_body) {
    composition = await composeConversationalReply({
      kind: composeKind,
      channel: input.channel === "app" ? "app" : input.channel === "simulator" ? "simulator" : "whatsapp",
      user_text: input.text,
      // Explicar um aviso é falar SÓ do aviso: memória de relacionamento e conversas antigas faziam o
      // Nino atribuir "caixa negativo" a avisos que nunca falaram disso.
      history: (composeKind === "explain" ? history.slice(-2) : history).map((turn: any) => ({ role: turn.role === "user" ? "user" : "assistant", content: String(turn.content ?? "") })),
      relationship_context: composeKind === "explain" ? null : relationshipContext,
      deterministic_body: merged.composable_body,
      evidence: merged.evidence,
      allow_offer: suggestionsAllowed(durableUserContext),
      capture_memory: composeKind === "explain" ? false : memoryEnabled,
      today: new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }),
    }).catch((error) => {
      console.warn("[AgentCoreV2] composer failed", String((error as Error)?.message ?? error).slice(0, 160));
      return null;
    });
    if (composition?.mode === "composed") {
      // Review: the composer writes only the opening; the laid-out body follows.
      const composed = (composeKind === "review" || composeKind === "layout") && merged.layout_tail
        ? `${composition.text}\n\n${merged.layout_tail}`
        : composition.text;
      finalReply = merged.fixed_prefix ? `${merged.fixed_prefix}\n\n${composed}` : composed;
    }
  }

  // ---- Transparência de escopo herdado -------------------------------------
  // Recorte usado na resposta que não está na frase atual veio da conversa anterior:
  // a pessoa precisa saber disso e como sair (nunca em silêncio).
  if (merged.reply_kind === "info" && !merged.error) {
    const note = inheritedScopeNote(brainText, (merged.diagnostics?.scope_filters ?? []) as ScopeFilter[]);
    if (note) finalReply = `${finalReply}\n\n${note}`;
  }

  // ---- Relationship memory -------------------------------------------------
  const todayCivil = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  let rememberedNotes = 0;
  if (memoryEnabled && composition?.notes?.length) {
    for (const note of composition.notes) {
      // memory_keys.v1: a chave nasce do texto da nota (o modelo inventava uma chave por turno e duplicava a nota).
      const key = canonicalLifeKey(String(note.kind ?? ""), String(note.note ?? ""));
      if (!key) continue;
      // memory_layers.v1 (C2): porta única de gravação (sanitização, filtro sensível, contagem de inferências).
      const saved = await writeDurableMemory(sb, {
        user_id: input.user_id,
        kind: "context",
        key,
        value: {
          note: note.note,
          topic: note.kind,
          horizon: note.horizon,
          noted_at: todayCivil,
        },
        confidence: 0.8,
        source: "user",
        visibility: "user",
      }).catch(() => null);
      if (saved?.fact) rememberedNotes += 1;
    }
  }

  return await finishV2({
    sb, input, contract: merged.contract, reply: finalReply, reply_kind: merged.reply_kind,
    path: merged.path, started_at: started,
    tokens_in: brain.telemetry.tokens_in + (composition?.telemetry.tokens_in ?? 0) + selfRepair.tokens_in,
    tokens_out: brain.telemetry.tokens_out + (composition?.telemetry.tokens_out ?? 0) + selfRepair.tokens_out,
    llm_calls: Number(brain.telemetry.llm_calls ?? 0) + (composition?.telemetry.llm_calls ?? 0) + selfRepair.llm_calls,
    llm_ms: Number(brain.telemetry.latency_ms ?? 0) + Number(composition?.telemetry.latency_ms ?? 0),
    model: brain.telemetry.model, provider: brain.telemetry.provider,
    draft_id: merged.draft_id, result: merged.result, session_id,
    tools: merged.tools, tool_calls: merged.tool_calls,
    error: merged.error ?? semanticTechnicalFailure,
    memory, topic_repo: topicRepo, topic_resolution: topicResolution,
    active_period: merged.active_period,
    comparison_period: merged.comparison_period,
    diagnostics: {
      ...(merged.diagnostics ?? {}),
      ...(semanticProviderRecovery ? { semantic_provider_recovery: semanticProviderRecovery } : {}),
      ...(interpreterRetried ? { interpreter_retried: true } : {}),
      ...(selfRepair.attempted ? { self_repair: { version: SELF_REPAIR_VERSION, ...selfRepair } } : {}),
      // Motivo do interpretador (ex.: v3_bridge_rejected:temporal_expression_unresolved:…):
      // sem ele, um "qual período?" indevido não deixa rastro para diagnosticar.
      ...(brain.telemetry.error ? { brain_error: String(brain.telemetry.error).slice(0, 300) } : {}),
      v3_first: v3FirstEnabled,
      plan_steps: executions.map((execution) => ({
        mode: execution.contract.mode,
        domain: execution.contract.domain,
        advisory_kind: execution.contract.advisory_kind ?? null,
        reply_kind: execution.reply_kind,
        error: execution.error ?? null,
      })),
      composition: composition
        ? {
          version: composition.version,
          kind: composeKind,
          mode: composition.mode,
          reason: composition.reason,
          violations: composition.violations.slice(0, 6),
          model: composition.telemetry.model,
          latency_ms: composition.telemetry.latency_ms,
          notes_captured: composition.notes.length,
          notes_saved: rememberedNotes,
        }
        : { enabled: composerEnabled, kind: composeKind },
    },
  });
}

// ---------------------------------------------------------------------------
// Contract execution (one step of a possibly compound turn)
// ---------------------------------------------------------------------------

type ContractExecutionContext = {
  sb: any;
  input: HandleTurnInput;
  brainText: string;
  memory: ConversationMemory | null;
  groundedReference: any;
  semanticResolutionPath: HandleTurnResult["path"];
  brainOk: boolean;
  fromClosedCompiler: boolean;
  durableUserContext: string | null;
  session_id: string | undefined;
  evidenceCache: ReturnType<typeof createTurnEvidenceCache>;
  advisorEnabled: boolean;
  recentProactive: RecentProactive | null;
  goalReferenceEnabled?: boolean;
};

type ToolCallRecord = { tool_name: string; args?: any; result?: any; ok: boolean; error?: string | null; duration_ms?: number };

/** Tempo da ferramenta, quando ela informou (rastreio `nino_turn_trace.v1`). */
function callDurationMs(call: unknown): number | undefined {
  const ms = Number((call as { duration_ms?: unknown } | null)?.duration_ms);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

type TurnExecution = {
  contract: CanonicalConversationTurnContract;
  reply: string;
  reply_kind: HandleTurnResult["reply_kind"];
  path: HandleTurnResult["path"];
  /** null = the text must reach the user verbatim (drafts, receipts, failures). */
  compose_kind: ComposeKind | null;
  evidence: unknown[];
  /** Laid-out body delivered verbatim after the composed opening ("review"). */
  layout_tail?: string | null;
  draft_id?: string;
  result?: unknown;
  tools?: string[];
  tool_calls?: ToolCallRecord[];
  error?: string | null;
  active_period?: { from: string; to: string; label?: string | null } | null;
  comparison_period?: { from: string; to: string } | null;
  diagnostics?: Record<string, unknown> | null;
};

const LEGACY_ADVISORY_FOR: Record<string, "financial_plan" | "next_best_action" | "goal_strategy"> = {
  scenario: "financial_plan",
  decision: "next_best_action",
  goal_projection: "goal_strategy",
};

function mergeExecutions(executions: TurnExecution[]): TurnExecution & {
  composable_body: string | null;
  fixed_prefix: string | null;
} {
  const primary = executions[0];
  if (executions.length === 1) {
    return {
      ...primary,
      composable_body: primary.compose_kind ? primary.reply : null,
      fixed_prefix: null,
    };
  }
  // A laid-out review inside a compound turn is delivered as is; only the
  // single-step review gets a composed opening.
  if (executions.some((execution) => execution.compose_kind === "review" || execution.compose_kind === "layout")) {
    executions = executions.map((execution) => execution.compose_kind === "review" || execution.compose_kind === "layout"
      ? { ...execution, compose_kind: null, layout_tail: null }
      : execution);
  }
  // Writes (drafts/receipts) must reach the user verbatim; the rest is composed
  // as a single conversational answer after the fixed part.
  const fixed = executions.filter((execution) => !execution.compose_kind);
  const composable = executions.filter((execution) => !!execution.compose_kind);
  const reply = executions.map((execution) => execution.reply.trim()).filter(Boolean).join("\n\n");
  const draft = executions.find((execution) => execution.reply_kind === "draft");
  const question = executions.find((execution) => execution.reply_kind === "question");
  const errors = executions.map((execution) => execution.error).filter(Boolean) as string[];
  const lastRead = [...executions].reverse().find((execution) => execution.active_period);
  const composeKind: ComposeKind | null = !composable.length
    ? null
    : composable.every((execution) => execution.compose_kind === "recovery")
      ? "recovery"
      : composable.every((execution) => execution.compose_kind === "explain")
        ? "explain"
        : composable.some((execution) => execution.compose_kind === "decision") ? "decision" : "compound";
  return {
    contract: (lastRead ?? primary).contract,
    reply,
    reply_kind: draft ? "draft" : question ? "question" : primary.reply_kind,
    path: executions.every((execution) => execution.path === "deterministic_tool") ? "deterministic_tool" : primary.path,
    compose_kind: composeKind,
    evidence: composable.flatMap((execution) => execution.evidence),
    draft_id: draft?.draft_id ?? primary.draft_id,
    result: draft?.result ?? primary.result,
    tools: executions.flatMap((execution) => execution.tools ?? []),
    tool_calls: executions.flatMap((execution) => execution.tool_calls ?? []),
    error: errors.length ? errors.join(";").slice(0, 300) : null,
    active_period: lastRead?.active_period ?? primary.active_period ?? null,
    comparison_period: lastRead?.comparison_period ?? primary.comparison_period ?? null,
    diagnostics: Object.assign({}, ...executions.map((execution) => execution.diagnostics ?? {})),
    composable_body: composable.length
      ? composable.map((execution) => execution.reply.trim()).filter(Boolean).join("\n\n")
      : null,
    fixed_prefix: fixed.length
      ? fixed.map((execution) => execution.reply.trim()).filter(Boolean).join("\n\n")
      : null,
  };
}

async function executeContract(
  ctx: ContractExecutionContext,
  contract: CanonicalConversationTurnContract,
): Promise<TurnExecution> {
  const { sb, input, memory, evidenceCache } = ctx;
  const brainText = ctx.brainText;

  if (contract.mode === "converse") {
    // Technical fallbacks and closed-compiler replies (which may carry
    // persisted evidence numbers) are delivered verbatim.
    // Conversa não grava: "já corrigi", "anotei" aqui seria um lançamento que não existe.
    if (!ctx.fromClosedCompiler && claimsCompletedWrite(contract.direct_reply)) {
      TURN_TRACES.get(input)?.notes.push("converse_write_claim_blocked");
      return {
        contract, reply: NO_WRITE_HAPPENED_REPLY, reply_kind: "info", path: ctx.semanticResolutionPath,
        compose_kind: null, evidence: [],
      };
    }
    return {
      contract, reply: contract.direct_reply!, reply_kind: "info", path: ctx.semanticResolutionPath,
      compose_kind: ctx.fromClosedCompiler ? null : ctx.brainOk ? "conversation" : "recovery",
      evidence: [],
    };
  }

  if (contract.mode === "clarify") {
    return {
      contract, reply: contract.clarification_question!, reply_kind: "question",
      path: ctx.semanticResolutionPath, compose_kind: null, evidence: [],
    };
  }

  if (contract.mode === "write") {
    const write = await executeBrainWriteTurn({
      sb,
      user_id: input.user_id,
      conversation_id: input.conversation_id,
      user_text: input.text,
      contract,
      evidenceCache,
    });
    if (!write.handled) {
      return {
        contract,
        reply: "Entendi o pedido, mas não consegui executá-lo com segurança. Não alterei nada.",
        reply_kind: "info", path: "deterministic_fallback", compose_kind: null, evidence: [],
        error: write.error ?? "conversation_brain_write_unhandled",
      };
    }
    const writeExecuted = Boolean(write.tool_name && write.reply_kind !== "question");
    return {
      contract, reply: write.reply,
      reply_kind: write.reply_kind === "draft" ? "draft" : write.reply_kind === "question" ? "question" : "info",
      path: ctx.semanticResolutionPath, compose_kind: null, evidence: [],
      draft_id: write.draft_id, result: write.tool_result,
      tools: writeExecuted && write.tool_name ? [write.tool_name] : [],
      tool_calls: writeExecuted && write.tool_name ? [{
        tool_name: write.tool_name,
        args: write.tool_args,
        result: write.tool_result,
        ok: !write.error,
        error: write.error ?? null,
      }] : [],
      error: write.error ?? null,
    };
  }

  const canonical = String(contract.canonical_request ?? brainText).trim();

  // Advisor reasoning: scenario / decision / goal projection.
  const runAdvisor = async (target: CanonicalConversationTurnContract): Promise<TurnExecution> => {
    const toolCtx = {
      sb, user_id: input.user_id, conversation_id: input.conversation_id, user_text: canonical, evidenceCache,
    } as any;
    const outcome = await executeAdvisorReasoning(target, {
      runTool: async (tool, toolArgs) => {
        const exec = await runTool(toolCtx, tool, toolArgs, { timeoutMs: 12_000, maxRetries: 1 });
        return { ok: exec.ok, result: exec.result, error: exec.error };
      },
      loadCategoryBaseline: async (category, window) => {
        const ids = await resolveCategoryIdsByName(sb, input.user_id, category);
        if (!ids.length) return { category, error: "category_not_found" as const };
        if (ids.length > 1) return { category, error: "category_ambiguous" as const };
        const buckets = await loadMonthlyExpenseBuckets(sb, {
          user_id: input.user_id, from: window.from, to: window.to, category_ids: ids,
        });
        const typical = typicalMonthlyPolicy({ buckets, window, preferred: "mean" });
        return { category, typical_monthly: typical.headline, months_with_data: typical.months_with_data, window };
      },
    }).catch((error) => {
      console.warn("[AgentCoreV2] advisor reasoning failed", String((error as Error)?.message ?? error).slice(0, 160));
      return null;
    });
    if (!outcome) {
      return {
        contract: target, reply: PROTECTED_ENGINE_FAILURE_REPLY, reply_kind: "info", path: "deterministic_fallback",
        compose_kind: null, evidence: [], error: "advisor_reasoning_failed",
      };
    }
    const calls = outcome.tool_calls.map((call) => ({
      tool_name: call.tool_name, args: call.args, result: call.result, ok: call.ok,
      duration_ms: callDurationMs(call),
    }));
    const asksQuestion = !outcome.ok && /\?\s*$/.test(outcome.reply.trim());
    return {
      contract: target, reply: outcome.reply,
      reply_kind: asksQuestion ? "question" : "info",
      path: "deterministic_tool",
      compose_kind: outcome.ok ? (outcome.kind === "decision" ? "decision" : "advisory") : null,
      evidence: [{ [outcome.kind]: outcome.facts }],
      tools: calls.map((call) => call.tool_name),
      tool_calls: calls,
      error: outcome.ok || asksQuestion ? null : outcome.error,
      diagnostics: { advisor_reasoning: { version: outcome.version, kind: outcome.kind, ok: outcome.ok, error: outcome.error } },
    };
  };
  // Grounded advice over the user's owned evidence, used when a legacy
  // advisory engine cannot answer (instead of the misleading generic failure).
  const groundedAdvice = () => runAdvisor({ ...contract, advisory_kind: "decision", advisory_params: contract.advisory_params ?? null });

  // Seguimento de um aviso do Nino ("me explica melhor", "por quê?", "e o que eu faço?"): o
  // assunto é a mensagem que ele acabou de mandar. Corpo = texto + fatos gravados; o compositor
  // explica e sugere o próximo passo, e a trava de números só aceita valores do aviso/fatos.
  if (contract.domain === "advisory" && contract.advisory_kind === "explain_message") {
    const recent = ctx.recentProactive;
    if (!recent) {
      return {
        contract, reply: NO_RECENT_PROACTIVE_REPLY, reply_kind: "question",
        path: "deterministic_fallback", compose_kind: null, evidence: [], error: "no_recent_proactive_message",
      };
    }
    return {
      contract, reply: explainProactiveBody(recent), reply_kind: "info", path: "deterministic_tool",
      compose_kind: "explain",
      evidence: [{ proactive_message: { kind: recent.kind, suggestion_kind: recent.suggestion_kind, text: recent.body, facts: recent.facts } }],
      tools: [], tool_calls: [],
      diagnostics: { proactive_explain: { version: "nino_proactive_explain.v1", kind: recent.kind, suggestion_kind: recent.suggestion_kind } },
    };
  }

  // Period review: "como foi meu mês?" — a laid-out balance, not one number.
  if (contract.domain === "advisory" && contract.advisory_kind === "period_review") {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const resolved = resolvePeriodExpressions(normalizePeriodExpressions(contract.focus), canonical).periods[0] ?? null;
    const monthStart = `${today.slice(0, 8)}01`;
    const [year, month] = today.split("-").map(Number);
    const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const period = resolved
      ? { from: resolved.from, to: resolved.to, label: resolved.label ?? null, kind: contract.advisory_params?.period_grain ?? null }
      : { from: monthStart, to: monthEnd, label: null, kind: "month" as const };
    const toolCtx = {
      sb, user_id: input.user_id, conversation_id: input.conversation_id, user_text: canonical, evidenceCache,
    } as any;
    const review = await executePeriodReview({
      period,
      today,
      runTool: async (tool, toolArgs) => {
        const exec = await runTool(toolCtx, tool, toolArgs, { timeoutMs: 12_000, maxRetries: 1 });
        return { ok: exec.ok, result: exec.result, error: exec.error };
      },
    }).catch(() => null);
    const calls = (review?.tool_calls ?? []).map((call) => ({
      tool_name: call.tool_name, args: call.args, result: call.result, ok: call.ok,
      duration_ms: callDurationMs(call),
    }));
    if (!review?.ok) {
      return {
        contract, reply: review?.reply ?? "Não consegui juntar os números desse período agora. Se quiser, me pergunte uma parte específica, como quanto você gastou ou recebeu.",
        reply_kind: "info", path: "deterministic_fallback", compose_kind: null, evidence: [],
        tools: calls.map((call) => call.tool_name), tool_calls: calls,
        error: review?.error ?? "period_review_failed",
      };
    }
    return {
      contract, reply: review.reply, reply_kind: "info", path: "deterministic_tool",
      compose_kind: "review", layout_tail: review.blocks,
      evidence: [{ period_review: review.facts }],
      tools: calls.map((call) => call.tool_name), tool_calls: calls,
      // O período que de fato foi analisado (semana/mês que começou hoje vira o anterior completo).
      active_period: (() => { const p = reviewPeriodFor(period, today).period; return { from: p.from, to: p.to, label: p.label ?? null }; })(),
      diagnostics: { period_review: { version: review.version, ok: true } },
    };
  }

  // Metas de gasto: analisa o histórico e deixa metas + submetas prontas para
  // confirmar (nada é criado sem o "sim").
  if (contract.domain === "advisory" && contract.advisory_kind === "spending_goal_plan") {
    const toolCtx = {
      sb, user_id: input.user_id, conversation_id: input.conversation_id, user_text: canonical, evidenceCache,
    } as any;
    const plan = await executeSpendingGoalAdvice(toolCtx).catch((error) => ({
      ok: false as const,
      reply: "Não consegui analisar seu histórico agora. Nenhuma meta foi criada; tente de novo em instantes.",
      error: String((error as Error)?.message ?? error).slice(0, 160),
    }));
    if (!plan.ok) {
      return {
        contract, reply: plan.reply, reply_kind: /\?\s*$/.test(plan.reply.trim()) ? "question" : "info",
        path: "deterministic_tool", compose_kind: null, evidence: [], error: plan.error,
      };
    }
    return {
      contract, reply: plan.reply, reply_kind: "draft", path: "deterministic_tool", compose_kind: null,
      draft_id: plan.draft_id ?? undefined,
      evidence: [{ spending_goal_plan: plan.facts }],
      tools: ["spending_goal_advice"],
      tool_calls: [{ tool_name: "spending_goal_advice", args: {}, result: plan.facts, ok: true }],
      diagnostics: { spending_goal_plan: { version: String(plan.facts.version ?? ""), ok: true } },
    };
  }

  if (contract.domain === "advisory" && isAdvisorReasoningKind(contract.advisory_kind)) {
    if (ctx.advisorEnabled) return await runAdvisor(contract);
    contract = { ...contract, advisory_kind: LEGACY_ADVISORY_FOR[contract.advisory_kind!] ?? "next_best_action" };
  }

  const advisory = resolveBrainAdvisory(contract, { goal_reference: ctx.goalReferenceEnabled === true });
  if (advisory) {
    const advisoryTurn = await executeDeterministicCapability(sb, {
      user_id: input.user_id,
      conversation_id: input.conversation_id,
      user_text: canonical,
      capability: advisory.capability,
      evidenceCache,
    }).catch(() => null);

    const legacyFailed = !advisoryTurn || advisoryTurn.finish === "tool_error"
      || !(advisoryTurn.toolCalls ?? []).some((call: any) => call.ok === true);
    if (legacyFailed && ctx.advisorEnabled) return await groundedAdvice();
    if (advisoryTurn) {
      const toolCalls = advisoryTurn.toolCalls ?? [];
      const asksQuestion = /\?\s*$/.test(String(advisoryTurn.reply ?? "").trim())
        && toolCalls.some((call: any) => call.ok === true);
      const succeeded = advisoryTurn.finish !== "tool_error" && toolCalls.some((call: any) => call.ok === true);
      return {
        contract, reply: advisoryTurn.reply,
        reply_kind: asksQuestion ? "question" : "info",
        path: "deterministic_tool",
        compose_kind: succeeded ? "advisory" : null,
        evidence: toolCalls.filter((call: any) => call.ok === true).map((call: any) => call.result),
        tools: toolCalls.map((call: any) => String(call.tool_name ?? "")).filter(Boolean),
        tool_calls: toolCalls.map((call: any) => ({
          tool_name: String(call.tool_name ?? "advisory_engine"),
          args: call.args,
          result: call.result,
          ok: call.ok === true,
          duration_ms: callDurationMs(call),
        })),
        error: advisoryTurn.finish === "tool_error"
          ? String(toolCalls.find((call: any) => call.ok === false)?.error ?? "advisory_engine_error")
          : null,
      };
    }
  }
  if (contract.domain === "advisory" && ctx.advisorEnabled) return await groundedAdvice();

  const plan = buildTurnPlan({ text: canonical, history: [] });
  const comparisonIntent = contract.financial_read?.queries.some((query) => query.operation === "compare") ?? false;
  // A recusa honesta fala de "comparação" só quando a pergunta é mesmo uma comparação.
  const engineFailureReply = comparisonIntent ? PROTECTED_ENGINE_FAILURE_REPLY : READ_ENGINE_FAILURE_REPLY;
  const comparisonExpressions = comparisonPeriodExpressions(contract);
  const statisticalTargetExpression = contract.financial_read?.queries.find((query) =>
    query.operation === "compare"
    && query.comparison_baseline === "mean_previous_complete_months"
  )?.comparison_target_expression?.trim() || null;
  const multiPeriod = resolvePeriodExpressions(
    comparisonExpressions
      ?? (statisticalTargetExpression ? [statisticalTargetExpression] : normalizePeriodExpressions(contract.focus)),
    canonical,
  );
  const hasExplicitComparisonRoles = comparisonIntent
    && !!comparisonExpressions
    && multiPeriod.periods.length >= 2;
  // Base = período mais antigo, alvo = mais recente, seja qual for a ordem que o interpretador escreveu.
  const comparisonPeriods = hasExplicitComparisonRoles
    ? chronologicalComparisonPair(multiPeriod.periods)
    : multiPeriod.periods;
  // One temporal grounding authority for unambiguous current/previous month reads.
  // Resolve the original request BEFORE compiling the IR, rather than only
  // vetoing a self-consistent but wrong model interpretation after execution.
  // A single V3-approved compare query can be grounded by one deterministic
  // temporal relation, without overwriting compound query time scopes.
  // Never use the model-rewritten canonical_request as the source of truth
  // for temporal grounding. A valid semantic paraphrase may drop the phrase
  // "mesmo período" or add an inferred full-month boundary. The original user
  // message is immutable; the deterministic calendar relation derives from it.
  const requestedMonthComparison = scopeForSingleComparison(contract, input.text);
  const explicitBasePeriod = requestedMonthComparison
    ? { ...requestedMonthComparison.target, label: "mês atual até hoje" }
    : hasExplicitComparisonRoles ? comparisonPeriods[1] : comparisonPeriods[0];
  const lastRelatedPeriod = memory?.last_analysis?.period ?? memory?.last_tool_context?.period ?? null;
  const periodPolicy = resolveImplicitPeriod({
    explicit: explicitBasePeriod,
    active: memory?.active_period ?? null,
    last_related: lastRelatedPeriod,
    current_month: plan.effective_period,
  });
  const basePeriod = periodPolicy.period;
  const rawComparisonPeriod = requestedMonthComparison
    ? { ...requestedMonthComparison.baseline, label: requestedMonthComparison.mode === "previous_full_month"
      ? "mês anterior inteiro" : "mesmos dias do mês anterior" }
    : hasExplicitComparisonRoles ? comparisonPeriods[0] : comparablePrevious(basePeriod);
  // "Mesmo período do mês anterior" / "nesse período": o recorte de comparação tem os mesmos dias do período atual,
  // não o mês anterior inteiro (01/11–18/11 contra 01/10–31/10 dava uma queda inventada de 86,7%).
  const sameWindow = comparisonIntent && !requestedMonthComparison
    ? sameWindowComparison(input.text, basePeriod, rawComparisonPeriod) : null;
  const resolvedComparisonPeriod = sameWindow
    ? { ...rawComparisonPeriod, from: sameWindow.from, to: sameWindow.to, label: "mesmos dias do mês anterior" }
    : rawComparisonPeriod;
  const resolvedPeriodList = requestedMonthComparison
    ? [rawComparisonPeriod, basePeriod]
    : sameWindow && hasExplicitComparisonRoles
      ? [{ ...comparisonPeriods[0], from: sameWindow.from, to: sameWindow.to, label: "mesmos dias do mês anterior" }, ...comparisonPeriods.slice(1)]
      : comparisonPeriods;
  // Conta sobre períodos (soma/média), decidida pelo interpretador. "Média por mês de agosto a outubro" dito como
  // UM período vira os meses inteiros desse período: a média é a conta sobre os totais de cada mês.
  const periodCombine = comparisonIntent ? null
    : (contract.financial_read?.queries.find((query) => query.combine)?.combine ?? null);
  const splitMonths = periodCombine === "average" && resolvedPeriodList.length === 1
    ? splitWholeMonths(resolvedPeriodList[0])
    : null;
  // Resultado acumulado (receitas − gastos): meses contíguos viram UMA janela; receitas e gastos rodam uma vez
  // cada sobre ela (cabe no limite de consultas e a conta é a mesma).
  const netWindow = periodCombine === "net" && resolvedPeriodList.length >= 2
    ? mergeContiguous(resolvedPeriodList)
    : null;
  const netPeriod = netWindow
    ? { ...resolvedPeriodList[0], from: netWindow.from, to: netWindow.to, label: `${resolvedPeriodList[0].label ?? ""} a ${resolvedPeriodList[resolvedPeriodList.length - 1].label ?? ""}`.trim() }
    : null;
  const executionPeriods = splitMonths ?? (netPeriod ? [netPeriod] : resolvedPeriodList);
  // A resolved temporal relation is a grounding fact, not a second LLM
  // interpretation. Keep the legacy contract temporal proof in sync with the
  // exact pair the deterministic engine will use. Never change entity/metric.
  const groundedTurn = requestedMonthComparison
    ? groundComparisonTurn(contract, requestedMonthComparison)
    : splitMonths || netPeriod
      // As janelas executadas passam a ser essas; o contrato registra exatamente essas janelas.
      ? { ...contract, focus: { ...contract.focus, period_expressions: (splitMonths ?? [netPeriod!]).map((m) => `${m.from}..${m.to}`) } }
      : contract;
  const acts = dialogueActsFromContract(contract) as DialogueActLabel[];
  const constraints = constraintsFromContract(contract, canonical);
  const state = ctx.session_id ? await getState(sb, ctx.session_id).catch(() => null) : null;

  const contractQueryCount = Math.max(
    1,
    Math.min(MAX_IR_QUERIES, contract.financial_read?.queries.length ?? 1),
  );
  const authoritativeInvestigationEnabled = false;

  const semantic = await runSemanticTurn({
    text: canonical,
    acts,
    constraints,
    period: {
      from: (netPeriod ?? basePeriod).from,
      to: (netPeriod ?? basePeriod).to,
      label: (netPeriod ?? basePeriod).label,
    },
    comparison_period: resolvedComparisonPeriod,
    periods: executionPeriods.length >= 2 ? executionPeriods : null,
    comparison_intent: comparisonIntent,
    combine: periodCombine,
    previous_query: contract.inherit_focus ? (memory?.conversation_summary ?? null) : null,
    topic_state: state?.semantic_topic_state ?? null,
    max_queries: contractQueryCount,
    investigation_enabled: authoritativeInvestigationEnabled,
    preservation_enforced: true,
    typical_monthly_enabled: true,
    generic_aggregate_enabled: await isEnabled("generic_aggregate_v1", input.user_id).catch(() => false),
    authoritative_contract: true,
    failure_reply: engineFailureReply,
  }, {
    compile: async (args) => {
      if (args.replan) return null;
      const compiled = compileFinancialReadFromTurn({
        turn: groundedTurn,
        period: {
          from: (netPeriod ?? basePeriod).from,
          to: (netPeriod ?? basePeriod).to,
          label: (netPeriod ?? basePeriod).label ?? "período solicitado",
        },
        comparison_period: resolvedComparisonPeriod
          ? {
            from: resolvedComparisonPeriod.from,
            to: resolvedComparisonPeriod.to,
            label: resolvedComparisonPeriod.label ?? "período anterior",
          }
          : null,
      });
      return compiled ?? {
        ir: null,
        telemetry: {
          model: "deterministic:turn_contract",
          llm_calls: 0,
          tokens_in: 0,
          tokens_out: 0,
          latency_ms: 0,
          ok: false,
          error: "turn_contract_financial_adapter_failed",
          source: "unavailable" as const,
        },
      };
    },
    runEngine: async (tool, toolArgs) => {
      const scopedArgs = applyGroundedReferenceScope(tool, toolArgs, ctx.groundedReference);
      const exec = await runTool({
        sb,
        user_id: input.user_id,
        conversation_id: input.conversation_id,
        user_text: canonical,
        evidenceCache,
      } as any, tool, scopedArgs, { timeoutMs: 12_000, maxRetries: 1 });
      return { ok: exec.ok, result: exec.result, error: exec.error, duration_ms: exec.duration_ms };
    },
    runTypicalMonthly: async (query) => {
      // Série por grão (dia/semana/trimestre) com recorte: um motor, um template.
      if (isScopedSeriesGrain(query.grain) && query.time.aspect === "trend") {
        const categoryLabel = query.filters.find((f) => f.field === "category")?.value ?? null;
        const merchantLabel = query.filters.find((f) => f.field === "merchant")?.value ?? null;
        const categoryIds = categoryLabel
          ? await resolveCategoryIdsByName(sb, input.user_id, String(categoryLabel))
          : null;
        if (categoryLabel && (!categoryIds || !categoryIds.length)) return { domain_error: "category_not_found" as const };
        if (categoryLabel && categoryIds && categoryIds.length > 1) return { domain_error: "category_ambiguous" as const };
        if (!query.time.from || !query.time.to) return null;
        // Janela legível por grão (ex.: no máximo ~3 meses dia a dia).
        const window = capSeriesWindow(query.grain, String(query.time.from), String(query.time.to));
        const result = await loadScopedSeries(sb, {
          user_id: input.user_id,
          grain: query.grain,
          from: window.from,
          to: window.to,
          category_ids: categoryIds,
          category_label: categoryLabel ? String(categoryLabel) : null,
          merchant: merchantLabel ? String(merchantLabel) : null,
        });
        return {
          text: scopedSeriesText(result),
          executed_ir: scopedSeriesExecutedIR(query, result),
          engine: SCOPED_SERIES_ENGINE,
          result,
        };
      }
      if (query.grain === "month" && query.time.aspect === "trend") {
        const categoryLabel = query.filters.find((f) => f.field === "category")?.value ?? null;
        const merchantLabel = query.filters.find((f) => f.field === "merchant")?.value ?? null;
        const categoryIds = categoryLabel
          ? await resolveCategoryIdsByName(sb, input.user_id, String(categoryLabel))
          : null;
        if (categoryLabel && (!categoryIds || !categoryIds.length)) {
          return { domain_error: "category_not_found" as const };
        }
        if (categoryLabel && categoryIds && categoryIds.length > 1) {
          return { domain_error: "category_ambiguous" as const };
        }
        const from = String(query.time.from ?? "");
        const to = String(query.time.to ?? "");
        if (!from || !to) return null;
        const result = await loadMonthlySpendingSeries(sb, {
          user_id: input.user_id,
          from, to,
          category_ids: categoryIds,
          category_label: categoryLabel ? String(categoryLabel) : null,
          merchant: merchantLabel ? String(merchantLabel) : null,
        });
        return {
          text: monthlySpendingSeriesText(result),
          executed_ir: monthlySeriesExecutedIR(query, result),
          engine: "spending_timeseries_monthly",
          result,
        };
      }

      const label = query.filters.find((f) => f.field === "category")?.value ?? null;
      const categoryIds = label ? await resolveCategoryIdsByName(sb, input.user_id, String(label)) : null;
      if (label && (!categoryIds || !categoryIds.length)) return { domain_error: "category_not_found" as const };
      if (label && categoryIds && categoryIds.length > 1) return { domain_error: "category_ambiguous" as const };
      const window = { from: query.time.from!, to: query.time.to!, n: query.time.n ?? 6 };
      const buckets = await loadMonthlyExpenseBuckets(sb, {
        user_id: input.user_id, from: window.from, to: window.to, category_ids: categoryIds,
      });
      const result = typicalMonthlyPolicy({
        buckets, window, preferred: query.reduce === "mean" ? "mean" : "typical",
      });
      return {
        text: typicalMonthlyText(result, label ? String(label) : null),
        executed_ir: typicalMonthlyExecutedIR(query, result),
        engine: "typical_monthly_expense",
        result,
      };
    },
    loadOptions: async (slot) => (await loadClarificationOptions({ sb, user_id: input.user_id, slot })).options,
    recordStage: () => undefined,
  }).catch(() => null);

  if (!semantic) {
    return {
      contract, reply: engineFailureReply, reply_kind: "info", path: "deterministic_fallback",
      compose_kind: "recovery", evidence: [], error: "authoritative_semantic_pipeline_failed",
    };
  }
  if (ctx.session_id) {
    await patchState(sb, ctx.session_id, { semantic_topic_state: semantic.topic_state }).catch(() => undefined);
  }

  const financialReadContract = semantic.ir_v3
    ? buildFinancialReadContract({
      turn: alignTurnPeriods(groundedTurn, rawComparisonPeriod, sameWindow),
      requested: semantic.ir_v3,
      grounded_reference: ctx.groundedReference,
    })
    : null;
  const appliedReferenceScope = (semantic.turn?.toolCalls ?? [])
    .map((call: any) => executedReferenceScope(call?.result))
    .find((scope: any) => !!scope) ?? null;
  const baseFulfillment = financialReadContract
    ? verifyFinancialFulfillment({
      contract: financialReadContract,
      requested_text: input.text,
      preservation: semantic.preservation,
      grounding: semantic.grounding ?? null,
      tool_calls: (semantic.turn?.toolCalls ?? []).map((call: any) => ({
        tool_name: String(call.tool_name ?? ""),
        args: call.args,
        result: call.result,
        ok: call.ok === true,
      })),
      applied_reference_scope: appliedReferenceScope,
    })
    : null;
  // `nino_requested_period_gate.v1` (etapa 2 do plano de arquitetura): período pedido que nenhuma chamada leu (ex.:
  // "fechei dezembro" respondido com o saldo de hoje) não passa em silêncio. Em sombra só vai para o rastreio do turno;
  // com a chave `period_fulfillment_gate_v1` ligada para a pessoa, vira falha honesta em vez de número de outro período.
  const periodViolations = financialReadContract
    ? verifyRequestedPeriodsExecuted({
      contract: financialReadContract,
      tool_calls: (semantic.turn?.toolCalls ?? []).map((call: any) => ({ tool_name: String(call.tool_name ?? ""), args: call.args, result: call.result, ok: call.ok === true })),
      today: new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }),
    })
    : [];
  const periodGateOn = periodViolations.length
    ? await isEnabled("period_fulfillment_gate_v1", ctx.input.user_id).catch(() => false)
    : false;
  if (periodViolations.length) TURN_TRACES.get(ctx.input)?.notes.push(periodGateOn ? "period_gate_block" : "period_gate_shadow");
  const fulfillment = baseFulfillment && periodGateOn && periodViolations.length
    ? { ...baseFulfillment, ok: false, violations: [...baseFulfillment.violations, ...periodViolations] }
    : baseFulfillment;

  let reply = semantic.turn?.reply
    ?? semantic.canonical_fallback?.honest_reply
    ?? "Entendi a pergunta, mas não consegui fechar uma resposta segura com os dados disponíveis.";
  let replyKind: HandleTurnResult["reply_kind"] = semantic.status === "clarification_required" ? "question" : "info";
  // Entidade inexistente (cartão, categoria, conta): a recusa honesta com as opções reais
  // JÁ é a resposta e não carrega número algum. Não há execução para comparar com o
  // pedido, então o gate de cumprimento a trocava por uma frase genérica.
  const honestDomainFailure = semantic.telemetry?.executed_by === "honest_domain_failure";
  const fulfillmentBlocked = !!fulfillment && !fulfillment.ok && !!semantic.turn && !honestDomainFailure;
  if (fulfillmentBlocked) {
    reply = engineFailureReply;
    replyKind = "info";
  }
  if (replyKind === "info" && !fulfillmentBlocked && suggestionsAllowed(ctx.durableUserContext)) {
    const offerGoal = DIALOGUE_TURNS.get(ctx.input)?.mode === "on"
      ? activeGoalFromTurn({ focus_goal: contract.focus?.goal ?? null, tool_calls: semantic.turn?.toolCalls ?? [] })
      : null;
    const suggestion = suggestionForSemantic(semantic, offerGoal);
    if (suggestion && !detectContinuationOffer(reply)) reply = `${reply}\n\n${suggestion}`;
  }

  const semanticContractFailed = semantic.telemetry?.executed_by === "contract_failed_closed";
  const semanticUnsupported = semantic.status === "unsupported" && !semantic.turn;
  const successfulSemanticExecution = (semantic.turn?.toolCalls ?? []).some((call) => call?.ok === true);
  const toolCalls = (semantic.turn?.toolCalls ?? []).map((call: any) => ({
    tool_name: String(call.tool_name ?? "semantic_engine"),
    args: call.args,
    result: call.result,
    ok: call.ok === true,
    duration_ms: callDurationMs(call),
  }));

  // "Onde mais gastei?": o ranking ganha leitura de assessor (peso de cada
  // categoria, compromisso escolhido, reembolso que voltou, teto estourado).
  const extraEvidence: unknown[] = [];
  const rankingCall = successfulSemanticExecution && !fulfillmentBlocked && toolCalls.length === 1
    ? toolCalls.find((call) => call.ok && call.tool_name === "analyze_spending")
    : null;
  const ranking = rankingCall?.result as any;
  if (ranking && ranking.metric === "expense" && ranking.group_by === "category"
    && ["rank", "breakdown"].includes(String(ranking.view)) && !ranking.filters?.category
    && (ranking.categories?.length ?? 0) >= 2) {
    const reading = await executeCategoryReading({
      spending: ranking,
      today: new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }),
      runTool: async (tool, toolArgs) => {
        const exec = await runTool({
          sb, user_id: input.user_id, conversation_id: input.conversation_id, user_text: canonical, evidenceCache,
        } as any, tool, toolArgs, { timeoutMs: 8_000, maxRetries: 0 });
        return { ok: exec.ok, result: exec.result, error: exec.error };
      },
    }).catch(() => null);
    if (reading) {
      reply = reading.body;
      extraEvidence.push({ category_reading: reading.facts });
    }
  }

  // Série (mês a mês, dia a dia) e ranking com leitura: o conteúdo diagramado
  // vai inteiro; a voz escreve só a abertura. Antes o compositor resumia a
  // série e a lista de meses sumia ("quero mês a mês" pedido de novo).
  // Comparação entre períodos entra aqui: o corpo determinístico nomeia cada mês com seu total, e o
  // compositor reescrevia os números trocando os meses de lugar ("outubro R$ 18 mil" sendo setembro).
  const SERIES_ENGINES = new Set(["spending_timeseries_monthly", SCOPED_SERIES_ENGINE, "compare_periods", "compare_to_monthly_average"]);
  const laidOut = replyKind === "info" && !fulfillmentBlocked && successfulSemanticExecution && !!semantic.turn
    && (extraEvidence.length > 0 || (toolCalls.length === 1 && SERIES_ENGINES.has(toolCalls[0].tool_name)));
  return {
    contract, reply, reply_kind: replyKind,
    path: ctx.semanticResolutionPath,
    layout_tail: laidOut ? reply : null,
    compose_kind: laidOut
      ? "layout"
      // A recusa de domínio traz as opções reais do banco: o compositor não a reescreve.
      : replyKind === "info" && !fulfillmentBlocked && !honestDomainFailure && successfulSemanticExecution && !!semantic.turn
      ? "answer"
      // Honest failure (blocked, unsupported, no data): keep it honest but
      // human, answering the conversational part without any amount.
      : replyKind === "info" && !honestDomainFailure && (fulfillmentBlocked || !successfulSemanticExecution)
        ? "recovery"
        : null,
    evidence: [...toolCalls.filter((call) => call.ok).map((call) => call.result), ...extraEvidence],
    tools: semantic.engines,
    tool_calls: toolCalls,
    error: fulfillmentBlocked
      // O motivo vai junto do código: sem ele o log só dizia "mismatch" e era
      // preciso reproduzir o turno para descobrir o que o gate recusou.
      ? `contract_fulfillment_blocked:${[...new Set(fulfillment!.violations.map((v) => `${v.code}(${String(v.detail ?? "").slice(0, 48)})`))].join(",")}`.slice(0, 300)
      : semanticContractFailed
        ? `semantic_contract_failed_closed:${semantic.status}`.slice(0, 300)
      : semanticUnsupported
        ? `semantic_unsupported:${semantic.validation?.errors.join(",") || "no_engine"}`.slice(0, 300)
      : semantic.turn ? null : (semantic.errors.length ? semantic.errors.join(";").slice(0, 300) : null),
    active_period: successfulSemanticExecution && semantic.ir_v2?.period
      ? { from: semantic.ir_v2.period.from, to: semantic.ir_v2.period.to, label: semantic.ir_v2.period.label ?? null }
      : memory?.active_period ?? { from: basePeriod.from, to: basePeriod.to, label: basePeriod.label ?? null },
    comparison_period: successfulSemanticExecution && semantic.ir_v2?.comparison_period
      ? { from: semantic.ir_v2.comparison_period.from, to: semantic.ir_v2.comparison_period.to }
      : memory?.comparison_period ?? null,
    diagnostics: {
      semantic_status: semantic.status,
      executed_by: semantic.telemetry?.executed_by ?? null,
      mapped_tools: semantic.validation?.mapped.map((item) => item.tool) ?? [],
      validation_errors: semantic.validation?.errors ?? [],
      plan: executionPlanTelemetry(semantic.ir_v2),
      // Recorte que a resposta usou (campo e valor), para a transparência de escopo herdado.
      scope_filters: successfulSemanticExecution
        ? (semantic.ir_v2?.queries ?? []).flatMap((q) => (q.filters ?? []).map((f) => ({ field: f.field, value: String(f.value) })))
        : [],
      // Por que um turno executável não virou resposta: códigos dos gates, sem texto do usuário.
      gates: {
        errors: (semantic.errors ?? []).slice(0, 6).map((e) => String(e).slice(0, 80)),
        grounding: (semantic.grounding?.violations ?? []).slice(0, 6)
          .map((v) => `${v.kind}:${String(v.detail ?? v.status).slice(0, 60)}${["money", "percentage", "count"].includes(String(v.kind)) ? `:${String(v.token).slice(0, 24)}` : ""}`),
        preservation: (semantic.preservation?.mismatches ?? []).slice(0, 6)
          .map((m) => `${m.slot}:${m.reason}`.slice(0, 80)),
      },
      unsupported_queries: semantic.validation?.unsupported_queries ?? [],
      engines: semantic.engines,
      successful_execution: successfulSemanticExecution,
    },
  };
}

/** Rascunho de pagamento de dívida aberto → referência à dívida (para "paguei a parcela", "essa dívida"). */
async function openDraftReference(
  sb: any, userId: string, pending: PendingRow | null,
): Promise<ReturnType<typeof referenceFromOpenDraft>> {
  if (!pending || pending.kind !== "debt_payment") return null;
  const debtId = String((pending.payload as Record<string, unknown> | null)?.debt_id ?? "");
  if (!debtId) return null;
  const { data } = await sb.from("debts").select("name").eq("id", debtId).eq("user_id", userId).maybeSingle();
  const name = String((data as { name?: string } | null)?.name ?? "").trim();
  if (!name) return null;
  return referenceFromOpenDraft({
    draft_id: pending.id, target: "debt", label: name,
    created_at: pending.created_at ?? new Date().toISOString(), expires_at: pending.expires_at,
  });
}
