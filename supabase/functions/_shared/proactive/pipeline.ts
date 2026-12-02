// deno-lint-ignore-file no-explicit-any
// proactive_multifinance.v1 — orquestração: contexto → sinais → situações →
// ranking → orçamento de atenção → fila de comunicação.
// A entrega final continua a cargo do dispatcher e das regras de convivência.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { buildMultiFinanceProactiveContext } from "./context.ts";
import { collectFinancialSignals } from "./signals.ts";
import { reconcilePaidDebtCommunications } from "./debtReconciliation.ts";
import { composeFinancialSituations } from "./situations.ts";
import { allocateAttention } from "./ranking.ts";
import { computeNextBestAction } from "../agent/behaviorWealth.ts";
import {
  buildDueChangeFollowups,
  reconcileChangeFollowupDeliveries,
  reconcileChangeDismissals,
  persistNextActionRecommendation,
} from "../agent/changeLoop.ts";
import { resolveBehavioralIntervention } from "../agent/behavioralPrinciples.ts";
import { composeChangeMessage, REMIND_CLOSING } from "../agent/changeMessage.ts";
import {
  attachTimingSignal,
  buildTimingContext,
  buildTimingSituations,
  loadPendingBehavioralEvents,
  loadTimingLearning,
  loadTimingWindows,
  markBehavioralEventsProcessed,
  recordTimingDeliveries,
  reconcileTimingOutcomes,
} from "./behavioralTimingRuntime.ts";


import { presentSituation } from "./presentation.ts";
import { applyDataQuality, incomeDataRequest } from "./dataQuality.ts";
import { applyUserModel } from "./userModel.ts";
import { loadCardCycles, loadDataQuality, loadDiscoveryInputs, loadDismissedTopics, loadContextAnswers, loadDeliveredWeekendForecasts, loadNudgeGoals, loadNudgeTransactions, loadPriorityEvents, loadRecentDeliveries, loadUserModel } from "./profileLoaders.ts";
import { applyLearningAdjustment, learnFromPriorityEvents, mergeLearning, withoutDismissed } from "./priorityLearning.ts";
import { buildPriorityFeed, writePriorityFeed } from "./priorityFeed.ts";
import { loadDeliveryOutcomeEvents } from "./deliveryOutcomes.ts";
import { chargeEventSituations, loadRecentCharges } from "./chargeEventSituations.ts";
import { reminderSituations, isReminderHour } from "./reminders.ts";
import { coveredByDueReminders } from "./dueReminders.ts";
import { discoverySituation, isDiscoveryHour } from "./featureDiscovery.ts";
import { buildWeekendRecaps, weekendRecapSituation } from "./weekendRecap.ts";
import { buildWeekendForecasts, goalsFromReadings, weekendCoveredCategories } from "./weekendForecast.ts";
import { weekendForecastSituation } from "./weekendMessages.ts";
import { buildDayPlanRecaps, dayPlanRecapSituation, withDayPlanOffer } from "./dayPlanOffer.ts";
import { validAnswers } from "./habitContext.ts";
import { hasActivePlan, loadAcceptedDayPlans, loadActivePlanRows, loadAcceptedCommitments, loadCommitmentForecasts, loadDecidedWeekendCategories, persistWeekendOffer, recordCommitmentOutcomes } from "./weekendCommitments.ts";
import { buildWeekdayProjection, isWeekdayNudgeWindow, weekdayNudgeSituation } from "./weekdayNudge.ts";
import { benefitSituations, isBenefitAlertWindow, loadBenefitState } from "./benefitSituations.ts";
import { spendingGoalSituations } from "./spendingGoalSituations.ts";
import { pyramidLevelOf, usageFromDeliveries, withPyramid } from "./pillars.ts";
import { proposeActionFor } from "../finance-core/proposedAction.ts";
import { loadDispatchGateInputs, makeCanDispatch } from "./dispatchGate.ts";
import { loadSpendingGoalContext, readGoals } from "../spendingGoals/runtime.ts";
import {
  DEFAULT_ATTENTION_BUDGET,
  PROACTIVE_MULTIFINANCE_VERSION,
  type AttentionBudget,
  type FinancialSituation,
  type ProactiveDecision,
} from "./contracts.ts";

export type MultiFinanceRunResult = {
  /** Presente só em simulação (persist=false). */
  preview?: Record<string, unknown>;
  version: string;
  user_id: string;
  as_of: string;
  signals: number;
  situations: number;
  delivered_candidates: number;
  suppressed: number;
  suppression_reasons: Record<string, number>;
  /** nino_behavioral_timing.v1 */
  behavioral_events: number;
  timing_situations: number;
  deferred_by_timing: number;
  top: Array<{
    fingerprint: string;
    type: string;
    score: number;
    effective_score: number;
    timing_score: number | null;
    timing_trigger: string | null;
    impact: number;
    domains: string[];
  }>;
};


function candidateFor(userId: string, situation: FinancialSituation) {
  return {
    user_id: userId,
    kind: situation.communication_kind,
    severity: situation.severity,
    title: situation.title,
    body: situation.body,
    action: situation.route ? { type: "open_route", route: situation.route } : {},
    evidence: {
      ...situation.evidence,
      situation_type: situation.type,
      situation_fingerprint: situation.fingerprint,
      domains: situation.domains,
      impact_amount: situation.impact_amount,
      confidence: situation.confidence,
      priority_score: situation.priority_score,
      score_reasons: situation.score_reasons,
      logical_topic_key: situation.fingerprint,
    },
    channel_ready: "both" as const,
    dedup_key: situation.fingerprint,
    expires_at: null as string | null,
  };
}

/** Fingerprints já comunicados nos últimos dias (sem mudança material). */
async function loadAlreadyDelivered(sb: SupabaseClient, userId: string, days: number) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data } = await sb.from("proactive_situations")
    .select("fingerprint,last_delivered_at,impact_amount")
    .eq("user_id", userId)
    .gte("last_delivered_at", since)
    .limit(200);
  return new Set(((data as any[]) ?? []).map((row) => String(row.fingerprint)));
}

/** Fingerprints que de fato saíram pelo WhatsApp na janela (fonte: fila de envio). */
async function loadWhatsappDelivered(sb: SupabaseClient, userId: string, days: number) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data } = await sb.from("outbound_messages")
    .select("metadata,status")
    .eq("user_id", userId)
    .eq("kind", "proactive")
    .gte("created_at", since)
    .not("status", "in", "(failed,dead_letter)")
    .limit(200);
  const out = new Set<string>();
  for (const row of ((data as any[]) ?? [])) {
    const fp = row?.metadata?.evidence?.situation_fingerprint ?? row?.metadata?.situation_fingerprint;
    if (fp) out.add(String(fp));
  }
  return out;
}

/** Highlights do snapshot vigente de `financial_performance.v1`. */
async function loadPerformanceHighlights(sb: SupabaseClient, userId: string) {
  const { data } = await sb.from("financial_performance_snapshots")
    .select("highlights,methodology,suppressed,headline,mode,as_of,created_at")
    .eq("user_id", userId)
    .is("invalidated_at", null)
    .order("as_of", { ascending: false })
    .limit(1);
  const row = ((data as any[]) ?? [])[0] as any;
  const items = Array.isArray(row?.highlights) ? row.highlights : [];
  return items.map((item: any) => ({
    id: String(item.id ?? item.topic_key ?? "highlight"),
    topic_key: String(item.topic_key ?? item.logical_topic_key ?? "performance:expense"),
    title: String(item.title ?? item.title_fact ?? ""),
    body: String(item.body ?? item.interpretation ?? ""),
    materiality: Number(item.materiality ?? item.financial_weight ?? 0),
    sentiment: (item.sentiment ?? "neutral") as "positive" | "negative" | "neutral",
    severity: (item.severity ?? "info") as "info" | "attention" | "critical",
    nature: item.nature ?? item.structural_or_timing ?? null,
    confidence: String(item.confidence ?? "medium"),
    actionable: Boolean(item.actionable),
    recommended_action: item.recommended_action ?? null,
    methodology: row?.methodology ?? null,
  })).filter((item: any) => item.title && Number.isFinite(item.materiality));
}

/** Afinidade aprendida por tópico (só ordena situações opcionais). */
async function loadTopicAffinity(sb: SupabaseClient, userId: string): Promise<Record<string, number>> {
  const { data } = await sb.from("user_advisor_topic_affinity")
    .select("topic_key,score")
    .eq("user_id", userId);
  const out: Record<string, number> = {};
  for (const row of ((data as any[]) ?? [])) out[String(row.topic_key)] = Number(row.score ?? 0);
  return out;
}

export async function runMultiFinanceProactive(
  sb: SupabaseClient,
  userId: string,
  opts: {
    persist?: boolean;
    channels?: Array<"app" | "whatsapp">;
    budget?: AttentionBudget;
    repeatWindowDays?: number;
    /** Relógio injetável (cenários sintéticos de evento). Padrão: agora. */
    now?: Date;
    /** Só em simulação (persist=false): bandeiras ligadas para a rodada, sem tocar no banco. */
    forceFlags?: string[];
  } = {},
): Promise<MultiFinanceRunResult> {
  const persist = opts.persist !== false;
  const now = opts.now ?? new Date();
  const forced = new Set(persist ? [] : (opts.forceFlags ?? []));
  const flagOn = (name: string) => forced.has(name)
    ? Promise.resolve(true)
    : import("../agent/core/FeatureFlags.ts").then((m) => m.isEnabled(name as never, userId)).catch(() => false);
  const channels = opts.channels ?? ["app"];
  const base = await buildMultiFinanceProactiveContext(sb, userId);
  // Reaproveita o que já está calculado: highlights do snapshot vigente e a
  // afinidade aprendida. Nenhum número novo nasce aqui.
  const [performanceHighlights, affinity] = await Promise.all([
    loadPerformanceHighlights(sb, userId),
    loadTopicAffinity(sb, userId),
  ]);
  const ctx = { ...base, performance_highlights: performanceHighlights, affinity };
  const signals = collectFinancialSignals(ctx);
  const situations = composeFinancialSituations(signals, ctx);

  // O governador de atenção recebe também a oportunidade de crescimento.
  // Riscos (caixa, dívida, vencimentos) continuam ganhando pelo score; patrimônio
  // só disputa atenção quando o próprio motor diz que a base está estável.
  const nextBest = await computeNextBestAction(sb, userId, { months: 12 }).catch(() => null);

  // Entregas já confirmadas (inclui ack assíncrono do WhatsApp) viram check-in
  // antes de recalcular follow-ups. Nenhum check-in nasce do ranking.
  if (persist) {
    // debt_obligation_truth.v1 — obrigação já paga não pode continuar viva em
    // situação, sugestão ou antecipação.
    await reconcilePaidDebtCommunications(sb, userId, base.as_of).catch(() => undefined);
    await reconcileChangeFollowupDeliveries(sb, userId).catch(() => undefined);
    // Dispensa feita no app também é resposta do usuário: entra no aprendizado
    // antes de decidir a próxima abordagem.
    await reconcileChangeDismissals(sb, userId).catch(() => undefined);
  }

  // Compromissos já aceitos voltam como follow-up no MESMO ranking, não em um
  // segundo sistema de notificações. Assim risco real pode vencer um check-in.
  const dueFollowups = await buildDueChangeFollowups(sb, userId).catch(() => []);
  situations.push(...dueFollowups);


  if (
    nextBest
    && (nextBest.stage === "fund_goal" || nextBest.stage === "build_wealth")
    && Number(nextBest.action.amount ?? 0) > 0
  ) {
    // A recomendação proativa é persistida: se a pessoa responder "quero",
    // existe uma recomendação canônica recente para revalidar e assumir.
    if (persist) {
      await persistNextActionRecommendation(sb, userId, nextBest, "proactive").catch(() => null);
    }
    const wealthIntervention = resolveBehavioralIntervention({
      stage: nextBest.stage,
      learningProfile: null,
      financialFacts: nextBest.financial_state as unknown as Record<string, unknown>,
    });

    situations.push({
      fingerprint: `${nextBest.version}:${nextBest.stage}:${nextBest.as_of}`,
      type: nextBest.stage,
      communication_kind: "wealth_building_action",
      severity: "info",
      title: nextBest.action.title,
      body: composeChangeMessage({
        baseMessage: nextBest.action.detail,
        instruction: wealthIntervention,
      }),
      primary_domain: nextBest.stage === "fund_goal" ? "goals" : "investments",
      domains: nextBest.stage === "fund_goal" ? ["goals", "investments"] : ["investments"],
      signals: [],
      impact_amount: Number(nextBest.action.amount ?? 0),
      days_until: null,
      confidence: nextBest.confidence,
      actionable: true,
      route: nextBest.action.route,
      priority_score: 0,
      score_reasons: [],
      evidence: {
        source: nextBest.version,
        stage: nextBest.stage,
        stage_reason: nextBest.stage_reason,
        truth_gate: nextBest.truth_gate,
        behavior_context: nextBest.behavior_context,
        financial_state: nextBest.financial_state,
        next_action: nextBest.action,
        behavioral_intervention: wealthIntervention,
        communication_instruction: wealthIntervention,
        deterministic_body: nextBest.action.detail,
        formula_version: nextBest.version,
      },
    });
  }

  // ---- nino_behavioral_timing.v1 -----------------------------------------
  // Evento econômico real -> janela de decisão -> intervenção no MESMO ranking.
  const [windows, learning, timingState] = await Promise.all([
    loadTimingWindows(sb).catch(() => ({} as any)),
    loadTimingLearning(sb, userId).catch(() => ({ learned: {}, dismissals: {} })),
    loadTimingSideFacts(sb, userId).catch(() => ({ has_active_goal: false, commitment_pending: false })),
  ]);
  const events = await loadPendingBehavioralEvents(sb, userId).catch(() => []);
  const timingCtx = buildTimingContext(ctx as any, nextBest, {
    has_active_goal: timingState.has_active_goal,
    commitment_pending: timingState.commitment_pending,
    learned: learning.learned,
    dismissals: learning.dismissals,
  });
  const timingBuild = buildTimingSituations({
    events,
    timingCtx,
    windows,
    nextBest,
    dismissals: learning.dismissals,
    alreadyFingerprinted: new Set(situations.map((situation) => situation.fingerprint)),
  });
  situations.push(...timingBuild.situations);
  // Timing também é sinal de ordem para os detectores que já existiam — nunca
  // bloqueio: quem já falava continua podendo falar.
  // ---- Fase 0/1: apresentação, qualidade do dado e modelo do usuário -------
  // Texto padronizado (moeda pt-BR, sem metodologia), situações que dependem
  // de dado incompleto perdem confiança (e viram um pedido de dado), e o que
  // toca meta/plano da pessoa ganha relevância com a conta feita aqui.
  const cash = (ctx.domains.cash ?? {}) as Record<string, unknown>;
  const [dataQuality, userModel, recentDeliveries, priorityEvents, dismissedTopics, nudgeTransactions, cardCycles, discovery] = await Promise.all([
    loadDataQuality(sb, userId, {
      today: ctx.as_of,
      current_month_income: Number(cash.current_month_income ?? 0),
      expected_income_rest_of_month: Number(cash.expected_income_rest_of_month ?? 0),
      current_month_expense: Number(cash.current_month_expense ?? 0),
    }).catch(() => null),
    loadUserModel(sb, userId, ctx.as_of).catch(() => null),
    // Leitura apenas: a simulação (persist=false) também respeita a janela.
    loadRecentDeliveries(sb, userId).catch(() => []),
    // delivery_outcome.v1: o resultado das entregas (WhatsApp e app) entra no mesmo aprendizado do card da Home.
    Promise.all([
      loadPriorityEvents(sb, userId).catch(() => []),
      flagOn("delivery_outcomes_v1")
        .then((on) => on ? loadDeliveryOutcomeEvents(sb, userId) : [])
        .catch(() => []),
    ]).then(([home, deliveries]) => [...home, ...deliveries]),
    loadDismissedTopics(sb, userId).catch(() => [] as string[]),
    // Aviso matinal só é avaliado de manhã (economiza a leitura no resto do dia).
    isWeekdayNudgeWindow(now) ? loadNudgeTransactions(sb, userId, ctx.as_of).catch(() => []) : Promise.resolve([]),
    isReminderHour(now) ? loadCardCycles(sb, userId).catch(() => []) : Promise.resolve([]),
    isDiscoveryHour(now) ? loadDiscoveryInputs(sb, userId).catch(() => null) : Promise.resolve(null),
  ]);
  // nino_priority_learning.v1 — o que a pessoa fez com os destaques.
  const priorityLearning = learnFromPriorityEvents(priorityEvents);
  ctx.learning = mergeLearning(ctx.learning, priorityLearning);
  // "Retomar de onde combinamos" só é verdade quando existe um combinado.
  const withoutUnfoundedRemind = (situation: FinancialSituation): FinancialSituation =>
    timingState.commitment_pending || !situation.body.includes(REMIND_CLOSING)
      ? situation
      : { ...situation, body: situation.body.replace(REMIND_CLOSING, "").trim() };
  let refined = situations.map(withoutUnfoundedRemind).map(presentSituation);
  if (dataQuality) {
    refined = applyDataQuality(refined, dataQuality);
    const request = incomeDataRequest(dataQuality, refined, ctx.as_of);
    if (request) refined.push(request);
  }
  // nino_weekend_forecast.v1 — sexta de manhã: o fim de semana como um bloco só (faixa, mês, projeção, quanto cabe).
  // nino_weekday_nudge.v2 — nos demais dias: onde o mês da categoria caminha e o que muda hoje.
  // Metas pela leitura canônica (período, estornos e regras de data já aplicados); o carregador simples é só reserva.
  const goalContext = nudgeTransactions.length ? await loadSpendingGoalContext(sb, userId, ctx.as_of).catch(() => null) : null;
  const nudgeGoals = goalContext
    ? goalsFromReadings(readGoals(goalContext), ctx.as_of)
    : nudgeTransactions.length ? await loadNudgeGoals(sb, userId, ctx.as_of).catch(() => ({})) : {};
  // Quem já decidiu na tela de hábitos (aceitou ou recusou o limite) não recebe a mesma oferta no WhatsApp.
  const decidedInApp = nudgeTransactions.length ? await loadDecidedWeekendCategories(sb, userId, ctx.as_of).catch(() => new Set<string>()) : new Set<string>();
  // Quem disse (na tela de hábitos) que o gasto já é planejado ou envolve outras pessoas não recebe pressão por limite.
  const contextAnswers = nudgeTransactions.length ? validAnswers(await loadContextAnswers(sb, userId).catch(() => []), ctx.as_of) : new Map<string, string[]>();
  const notALimitCase = (category: string) => ["planned", "for_others"].includes(contextAnswers.get(`weekend:${category}|planned_vs_spontaneous`)?.[0] ?? "");
  const weekendForecasts = nudgeTransactions.length
    ? buildWeekendForecasts(nudgeTransactions, ctx.as_of, nudgeGoals).filter((f) => !decidedInApp.has(f.category) && !notALimitCase(f.category))
    : [];
  const weekendForecast = weekendForecastSituation(weekendForecasts, ctx, now);
  if (weekendForecast) refined.push(weekendForecast);
  // nino_weekend_recap.v1 — segunda de manhã: previsto x realizado do fim de semana (só se a previsão foi entregue).
  const recapFriday = (() => {
    const [y, m, d] = ctx.as_of.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 1 ? new Date(Date.UTC(y, m - 1, d - 3)).toISOString().slice(0, 10) : null;
  })();
  if (recapFriday && nudgeTransactions.length) {
    const deliveredRows = await loadDeliveredWeekendForecasts(sb, userId, recapFriday).catch(() => []);
    // Combinado aceito sem registro de entrega (previsão enviada fora do fluxo normal) também fecha na segunda.
    const covered = new Set(deliveredRows.map((row: any) => row.forecast.category));
    const delivered = [
      ...deliveredRows,
      ...(await loadCommitmentForecasts(sb, userId, recapFriday).catch(() => [])).filter((row) => !covered.has(row.forecast.category)),
    ];
    const accepted = await loadAcceptedCommitments(sb, userId, recapFriday).catch(() => ({}));
    const recap = weekendRecapSituation(buildWeekendRecaps(delivered, nudgeTransactions, ctx.as_of, nudgeGoals, accepted), ctx, now);
    if (recap) refined.push(recap);
  }
  const nudgeProjection = nudgeTransactions.length
    ? buildWeekdayProjection(nudgeTransactions, ctx.as_of, nudgeGoals, weekendCoveredCategories(weekendForecasts.slice(0, 3)))
    : null;
  let nudge = weekdayNudgeSituation(nudgeProjection, ctx, now);
  // nino_day_plan_offer.v1 — por usuário, desligado por padrão: sem a flag o aviso é exatamente o anterior.
  const dayPlanOn = await flagOn("critical_day_plan_v1");
  if (dayPlanOn) {
    try {
      // Um plano ativo por vez: com um plano proposto/combinado em andamento, o aviso sai sem convite novo.
      const planBusy = nudge && nudgeProjection ? hasActivePlan(await loadActivePlanRows(sb, userId, ctx.as_of), ctx.as_of) : false;
      if (nudge && nudgeProjection && !planBusy && !decidedInApp.has(nudgeProjection.pattern.category)) nudge = withDayPlanOffer(nudge, nudgeProjection, ctx.as_of);
      // Fechamento do dia seguinte: plano aceito ontem (fora da sexta, que fecha na segunda) medido pelo gasto real.
      const yesterday = new Date(Date.parse(`${ctx.as_of}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
      if (nudgeTransactions.length && new Date(`${yesterday}T12:00:00Z`).getUTCDay() !== 5) {
        const plans = await loadAcceptedDayPlans(sb, userId, yesterday);
        const recap = dayPlanRecapSituation(buildDayPlanRecaps(plans, nudgeTransactions), ctx, now);
        if (recap) refined.push(recap);
      }
    } catch (error) {
      console.warn("[proactive] day plan skipped", String((error as Error)?.message ?? error).slice(0, 160));
    }
  }
  if (nudge) refined.push(nudge);
  // nino_reminders.v1 — avisar ANTES: contas do dia, fatura, fechamento, meio do mês.
  const known = new Set(refined.map((situation) => situation.fingerprint));
  const reminders = reminderSituations(ctx, now, cardCycles).filter((situation) => !known.has(situation.fingerprint));
  // Com o lembrete explícito da conta, a antecipação genérica do mesmo
  // vencimento (hoje/amanhã) sai: a pessoa recebe um aviso, não dois.
  if (reminders.some((situation) => situation.communication_kind === "bill_due_reminder")) {
    refined = refined.filter((situation) =>
      !(situation.communication_kind === "expected_recurring_payment" && (situation.days_until ?? 99) <= 1));
  }
  refined.push(...reminders);
  // charge_events.v1 (A3) — gatilho por acontecimento: cobrança duplicada que acabou de entrar (piloto por bandeira).
  const eventsOn = await flagOn("proactive_events_v1");
  if (eventsOn) {
    const charges = await loadRecentCharges(sb, userId, ctx.as_of).catch((error) => {
      console.warn("[proactive] charge events skipped", String((error as Error)?.message ?? error).slice(0, 160));
      return [];
    });
    const knownCharges = new Set(refined.map((situation) => situation.fingerprint));
    refined.push(...chargeEventSituations(charges, ctx, now).filter((situation) => !knownCharges.has(situation.fingerprint)));
  }
  // nino_benefit_alerts.v1 — Ticket Alimentação: avisa quando a projeção muda (estado novo = aviso novo).
  if (isBenefitAlertWindow(now)) {
    const benefitState = await loadBenefitState(sb, userId, ctx.as_of).catch(() => null);
    if (benefitState) {
      const knownBenefit = new Set(refined.map((situation) => situation.fingerprint));
      refined.push(...benefitSituations(benefitState, ctx, now).filter((situation) => !knownBenefit.has(situation.fingerprint)));
    }
  }
  // nino_spending_goals_comm.v1 — metas de gasto com submetas: intervir enquanto
  // ainda dá para corrigir o mês. A leitura rica substitui o aviso genérico de
  // teto da mesma meta (uma meta, uma mensagem).
  if (((ctx.domains.goals as unknown[]) ?? []).length > 0 && isReminderHour(now)) {
    const goalSituations = await (goalContext ? Promise.resolve(goalContext) : loadSpendingGoalContext(sb, userId, ctx.as_of))
      .then((sg) => {
        const readings = readGoals(sg);
        const covered = new Set<string>(((weekendForecast?.evidence as any)?.forecasts ?? []).map((x: any) => String(x?.category ?? "")));
        const coveredGoals = new Set(readings.filter((r) => covered.has(r.category_name)).map((r) => r.goal_id));
        // A previsão do fim de semana (faixa, projeção, folga) substitui o aviso de fim de semana da mesma meta.
        return spendingGoalSituations(ctx, sg, readings)
          .filter((s) => !(s.type === "spending_goal_weekend" && coveredGoals.has(String((s.evidence as any)?.goal_id ?? ""))));
      })
      .catch((error) => {
        console.warn("[proactive] spending goals skipped", String((error as Error)?.message ?? error).slice(0, 160));
        return [] as FinancialSituation[];
      });
    if (goalSituations.length) {
      const covered = new Set(goalSituations.map((situation) => String((situation.evidence as any)?.goal_id ?? "")).filter(Boolean));
      refined = refined.filter((situation) =>
        !(situation.type === "category_goal_pressure" && covered.has(String((situation.signals?.[0]?.evidence as any)?.goal_id ?? ""))));
      const knownNow = new Set(refined.map((situation) => situation.fingerprint));
      refined.push(...goalSituations.filter((situation) => !knownNow.has(situation.fingerprint)));
    }
  }
  if (userModel) refined = applyUserModel(refined, userModel);
  refined = applyLearningAdjustment(refined, priorityLearning);
  refined = withoutDismissed(refined, dismissedTopics);
  // nino_discovery.v1 — "sabia que dá pra…?": no máximo 1 por semana, nunca repete.
  const tip = discoverySituation({
    ctx,
    usage: discovery?.usage ?? null,
    history: discovery?.history ?? { sent_tip_ids: [], last_sent_at: null },
    competing: refined,
    now: now,
  });
  if (tip) refined = withoutDismissed([...refined, tip], dismissedTopics);

  const timedSituations = attachTimingSignal(refined, timingCtx, windows);

  const alreadyDelivered = persist
    ? await loadAlreadyDelivered(sb, userId, opts.repeatWindowDays ?? 5)
    : new Set<string>();

  // Aviso matinal e dica de uso: WhatsApp é medido pelo que saiu de fato por ele.
  const alreadyDeliveredWhatsapp = persist && alreadyDelivered.size
    ? await loadWhatsappDelivered(sb, userId, opts.repeatWindowDays ?? 5)
        .then((sent) => new Set([...alreadyDelivered].filter((fp) => sent.has(fp) || !/^nino_(weekday_nudge|weekend_forecast|weekend_recap|discovery)\./.test(fp))))
        .catch(() => undefined)
    : undefined;
  // Lembrete de vencimento dedicado ligado: o WhatsApp do motor não repete o mesmo aviso.
  const dueChannelOn = persist
    ? await sb.from("notification_preferences").select("due_reminders_enabled").eq("user_id", userId).maybeSingle()
        .then((r: any) => r?.data?.due_reminders_enabled === true).catch(() => false)
    : false;
  // nino_comm_pillars.v1 — por usuário, desligado por padrão: sem a flag o caminho é exatamente o anterior.
  // Import dinâmico: o leitor de flags usa o runtime do Deno e não deve entrar nos testes de unidade.
  const pillarsOn = await flagOn("comm_pillars_v1");
  // comm_pyramid.v1 — por usuário; só vale junto dos pilares.
  const pyramidOn = pillarsOn && await flagOn("comm_pyramid_v1");
  const gateInputs = pillarsOn ? await loadDispatchGateInputs(sb, userId).catch(() => null) : null;
  const { decisions, selected, ranked } = allocateAttention({
    pillars: pillarsOn
      ? { usage: pyramidOn ? withPyramid(usageFromDeliveries(recentDeliveries, now), recentDeliveries, now) : usageFromDeliveries(recentDeliveries, now) }
      : undefined,
    canDispatch: gateInputs ? makeCanDispatch({ ...gateInputs, recent: recentDeliveries }) : undefined,
    whatsappSkip: dueChannelOn ? coveredByDueReminders : undefined,
    situations: timedSituations,
    ctx,
    channels,
    budget: opts.budget ?? DEFAULT_ATTENTION_BUDGET,
    alreadyDelivered,
    alreadyDeliveredWhatsapp,
    recentDeliveries,
  });

  const suppressionReasons: Record<string, number> = {};
  for (const decision of decisions) {
    if (decision.decision !== "suppress") continue;
    suppressionReasons[decision.reason] = (suppressionReasons[decision.reason] ?? 0) + 1;
  }
  const deferredByTiming = decisions.filter((decision) => decision.decision === "defer").length;

  // nino_priority_feed.v1 — a mesma ordem vira a fila única de "o que importa".
  const priorityFeed = buildPriorityFeed(ranked, ctx);

  if (persist) {
    await persistRun(sb, userId, ctx.as_of, signals, ranked, decisions, selected);
    // A fila não pode derrubar a entrega: falha fica registrada e segue.
    await writePriorityFeed(sb, userId, ctx.as_of, priorityFeed)
      .catch((error) => console.warn("[proactive] priority_feed_write_failed", String((error as Error)?.message ?? error).slice(0, 160)));
    // Check-in NÃO nasce aqui: só depois de entrega confirmada pelo dispatcher.
    if (selected.length > 0) {
      const { error } = await sb.from("pending_proactive_suggestions")
        .upsert(selected.map((situation) => candidateFor(userId, situation)), {
          onConflict: "user_id,dedup_key", ignoreDuplicates: false,
        });
      if (error) throw new Error(`pending_proactive_suggestions_upsert:${error.message}`);
    }
    // Evento avaliado não volta à fila; o aprendizado de timing registra o que
    // foi escolhido e reconcilia o resultado das entregas anteriores.
    await markBehavioralEventsProcessed(sb, timingBuild.assessments).catch(() => undefined);
    await recordTimingDeliveries(sb, userId, selected).catch(() => undefined);
    await reconcileTimingOutcomes(sb, userId).catch(() => undefined);
  }

  return {
    version: PROACTIVE_MULTIFINANCE_VERSION,
    user_id: userId,
    as_of: ctx.as_of,
    signals: signals.length,
    situations: timedSituations.length,
    delivered_candidates: selected.length,
    suppressed: decisions.filter((decision) => decision.decision === "suppress").length,
    suppression_reasons: suppressionReasons,
    behavioral_events: events.length,
    timing_situations: timingBuild.situations.length,
    deferred_by_timing: deferredByTiming,
    top: ranked.slice(0, 5).map((situation) => ({
      fingerprint: situation.fingerprint,
      type: situation.type,
      score: situation.priority_score,
      effective_score: situation.effective_score ?? situation.priority_score,
      timing_score: situation.timing_score ?? null,
      timing_trigger: situation.timing_trigger ?? null,
      impact: situation.impact_amount,
      domains: situation.domains,
    })),
    // Simulação (persist=false): o que seria dito e por quê, para avaliação.
    ...(persist ? {} : {
      preview: {
        priority_feed: priorityFeed.map((item) => ({ rank: item.rank, kind: item.kind, title: item.title, score: item.priority_score })),
        data_quality: dataQuality,
        user_model: userModel
          ? { focus_goal: userModel.focus_goal?.name ?? null, goals: userModel.goals.length, notes: userModel.life_notes.length }
          : null,
        situations: ranked.map((situation) => ({
          fingerprint: situation.fingerprint,
          kind: situation.communication_kind,
          severity: situation.severity,
          title: situation.title,
          body: situation.body,
          confidence: situation.confidence,
          score: situation.priority_score,
          reasons: situation.score_reasons,
          // Avaliação de cenários de evento (A4): nível na pirâmide e a ação pronta que iria junto.
          level: pyramidLevelOf(situation),
          proposed_action: proposeActionFor({ kind: situation.communication_kind, evidence: situation.evidence }, ctx.as_of)?.confirm_text ?? null,
          decisions: decisions
            .filter((decision) => decision.fingerprint === situation.fingerprint)
            .map((decision) => `${decision.channel}:${decision.decision}:${decision.reason}`),
        })),
      },
    }),
  };
}

/** Fatos auxiliares do contexto de timing (existência, não cálculo de valor). */
async function loadTimingSideFacts(sb: SupabaseClient, userId: string) {
  const [goals, commitments] = await Promise.all([
    sb.from("goals").select("id").eq("user_id", userId).eq("status", "active").limit(1),
    sb.from("nino_change_commitments").select("id").eq("user_id", userId)
      .eq("status", "active").limit(1),
  ]);
  return {
    has_active_goal: (((goals.data as any[]) ?? []).length > 0),
    commitment_pending: (((commitments.data as any[]) ?? []).length > 0),
  };
}


async function persistRun(
  sb: SupabaseClient,
  userId: string,
  asOf: string,
  signals: ReturnType<typeof collectFinancialSignals>,
  situations: FinancialSituation[],
  decisions: ProactiveDecision[],
  selected: FinancialSituation[],
) {
  const nowIso = new Date().toISOString();
  const selectedKeys = new Set(selected.map((situation) => situation.fingerprint));

  if (signals.length > 0) {
    await sb.from("proactive_signals").upsert(signals.map((signal) => ({
      user_id: userId,
      as_of: asOf,
      signal_key: signal.key,
      domain: signal.domain,
      label: signal.label,
      amount: signal.amount,
      direction: signal.direction,
      event_date: signal.date,
      days_until: signal.days_until,
      confidence: signal.confidence,
      actionable: signal.actionable,
      evidence: signal.evidence,
      formula_version: PROACTIVE_MULTIFINANCE_VERSION,
    })), { onConflict: "user_id,as_of,signal_key", ignoreDuplicates: false });
  }

  if (situations.length > 0) {
    await sb.from("proactive_situations").upsert(situations.map((situation) => ({
      user_id: userId,
      fingerprint: situation.fingerprint,
      as_of: asOf,
      situation_type: situation.type,
      communication_kind: situation.communication_kind,
      severity: situation.severity,
      title: situation.title,
      body: situation.body,
      primary_domain: situation.primary_domain,
      domains: situation.domains,
      impact_amount: situation.impact_amount,
      days_until: situation.days_until,
      confidence: situation.confidence,
      actionable: situation.actionable,
      priority_score: situation.priority_score,
      score_reasons: situation.score_reasons,
      evidence: situation.evidence,
      timing_score: situation.timing_score ?? null,
      timing_trigger: situation.timing_trigger ?? null,
      timing_window: situation.timing_window ?? null,
      defer_until: situation.defer_until ?? null,
      last_seen_at: nowIso,
      ...(selectedKeys.has(situation.fingerprint) ? { last_delivered_at: nowIso } : {}),
      formula_version: PROACTIVE_MULTIFINANCE_VERSION,
    })), { onConflict: "user_id,fingerprint", ignoreDuplicates: false });
  }

  // Combinado do fim de semana: a oferta da sexta e o resultado da segunda só valem
  // depois que a mensagem foi de fato selecionada para entrega.
  for (const situation of situations) {
    if (!selectedKeys.has(situation.fingerprint)) continue;
    const evidence = (situation.evidence ?? {}) as Record<string, any>;
    if (situation.type === "weekend_forecast" && evidence.forecast?.category) {
      await persistWeekendOffer(sb, userId, {
        friday: String(evidence.forecast.friday ?? asOf),
        category: String(evidence.forecast.category),
        offer: evidence.offer ?? null,
        detail: String(evidence.detail ?? ""),
      }).catch((error) => console.warn("[proactive] weekend offer not persisted", String((error as Error)?.message ?? error).slice(0, 160)));
    }
    if (situation.type === "weekday_nudge" && evidence.offer?.category) {
      await persistWeekendOffer(sb, userId, {
        friday: String(evidence.offer.friday ?? asOf),
        category: String(evidence.offer.category),
        offer: evidence.offer,
        detail: "",
      }).catch((error) => console.warn("[proactive] day plan offer not persisted", String((error as Error)?.message ?? error).slice(0, 160)));
    }
    if ((situation.type === "weekend_recap" || situation.type === "day_plan_recap") && Array.isArray(evidence.commitment_outcomes)) {
      // Só fecha o combinado quando a mensagem foi de fato liberada no WhatsApp. Se o WhatsApp a segurou (limite, janela),
      // o combinado continua aberto e o fechamento volta no próximo ciclo, em vez de ficar "avaliado" sem a pessoa saber.
      const whatsappDecisions = decisions.filter((d) => d.fingerprint === situation.fingerprint && d.channel === "whatsapp");
      if (whatsappDecisions.length && !whatsappDecisions.some((d) => d.decision === "deliver")) continue;
      await recordCommitmentOutcomes(sb, userId, evidence.commitment_outcomes)
        .catch((error) => console.warn("[proactive] weekend outcome not persisted", String((error as Error)?.message ?? error).slice(0, 160)));
    }
  }

  if (decisions.length > 0) {
    // Log de decisão é auditoria: falha silenciosa aqui apagava o motivo real
    // de uma mensagem ter sido enviada ou adiada.
    const { error: decisionError } = await sb.from("proactive_decisions").insert(decisions.map((decision) => ({
      user_id: userId,
      as_of: asOf,
      fingerprint: decision.fingerprint,
      channel: decision.channel,
      decision: decision.decision,
      reason: decision.reason,
      priority_score: decision.priority_score,
      timing_score: decision.timing_score ?? null,
      timing_trigger: decision.timing_trigger ?? null,
      timing_window: decision.timing_window ?? null,
      defer_until: decision.defer_until ?? null,
      formula_version: PROACTIVE_MULTIFINANCE_VERSION,
    })));
    if (decisionError) {
      console.error("[proactive/pipeline] decision_log_insert_failed", String(decisionError.message).slice(0, 200));
    }
  }
}
