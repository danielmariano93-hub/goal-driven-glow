// CommunicationDispatcherV3 — catalogue policy + editable templates + real
// preview-safe rendering. It keeps the existing notification/outbound queues.
// deno-lint-ignore-file no-explicit-any

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  candidatePriorityScore,
  decideCommunication,
  DEFAULT_COMMUNICATION_POLICY,
  normalizeCommunicationPolicy,
  NINO_COMM_PRIORITY_VERSION,
  policyForUser,
  type CommunicationPolicySettings,
  type CommunicationPreferences,
  type DeliveryHistory,
} from "../../intelligence/communicationPolicy.ts";
import type { CommunicationCandidate } from "../../intelligence/contracts.ts";
import { communicationTopicKey } from "../../intelligence/logicalDedup.ts";
import { isAppTaskKind, meetsMateriality, rankInsights } from "../../intelligence/insightValue.ts";
import { DEFAULT_CARE_QUOTA, isCareKind, type CareQuota } from "../../intelligence/careKinds.ts";
import { isHabitKind } from "../../intelligence/habitKinds.ts";
import { confirmChangeFollowupDelivery } from "../changeLoop.ts";
import { applyCommunicationInstruction, instructionFromEvidence } from "../changeMessage.ts";
import { isEnabled } from "./FeatureFlags.ts";
import { debtSignal, proposeActionFor, type ProposedAction, type ProposedActionOptions } from "../../finance-core/proposedAction.ts";
import { resolveDebtPaymentAccount } from "./DebtPaymentAccount.ts";
import { buildNarrativeEvidencePack, NARRATIVE_EVIDENCE_PACK_VERSION } from "../narrative/NarrativeEvidencePack.ts";
import { narrativeEligibility } from "../narrative/TonePolicy.ts";
import { composeNarrative, type NarrativeResult } from "../narrative/NarrativeComposer.ts";
import { catalogAllowsChannel, type CatalogEntry } from "../../intelligence/catalogGate.ts";
import { withPillarContext } from "../../proactive/pillars.ts";
import { COMM_CONTRACT_VERSION, applyMessageContract, renderWhatsappMessage } from "./MessageContract.ts";
import { loadNarrativeContext } from "../narrative/NarrativeMemory.ts";
import { subjectKeyOf } from "../narrative/SignalGrouping.ts";
import { shift, today } from "../../finance-core/ninoClock.ts";

/**
 * Revalidação tardia (`comm_revalidation.v1`).
 *
 * Uma sugestão é gerada num tick e entregue em outro. Se a obrigação já foi
 * paga nesse intervalo, cobrar de novo é erro grave. Aqui reconferimos a
 * evidência na FONTE CANÔNICA (`debt_obligation_state`) imediatamente antes de
 * enfileirar/entregar — não recalculamos regra própria.
 */
/**
 * Identificador canônico da obrigação. Evidências antigas guardavam o id
 * aninhado dentro dos sinais — este é o ÚNICO ponto de compatibilidade.
 */
export function canonicalDebtId(evidence: Record<string, unknown> | null | undefined): string | null {
  const ev = (evidence ?? {}) as Record<string, unknown>;
  const direct = String(ev.debt_id ?? (ev as any).debtId ?? "").trim();
  if (direct) return direct;
  const signals = Array.isArray((ev as any).signals) ? (ev as any).signals as any[] : [];
  for (const signal of signals) {
    const nested = String(signal?.evidence?.debt_id ?? signal?.debt_id ?? "").trim();
    if (nested) return nested;
  }
  return null;
}

export type FreshnessVerdict = {
  fresh: boolean;
  reason: string | null;
  /** Fonte indisponível: adiar, nunca enviar sem validação. */
  defer: boolean;
  source: "debt_obligation_state" | "not_applicable" | "unavailable";
};

async function revalidateBeforeSend(
  sb: any,
  userId: string,
  candidate: { evidence?: Record<string, unknown> | null },
): Promise<FreshnessVerdict> {
  const debtId = canonicalDebtId(candidate.evidence);
  if (!debtId) return { fresh: true, reason: null, defer: false, source: "not_applicable" };
  try {
    const { data, error } = await sb.rpc("debt_obligation_state", {
      _user_id: userId,
      _as_of: today(),
      _due_soon_days: 7,
    });
    // Fail-safe: sem fonte canônica, cobrança de obrigação é ADIADA.
    if (error) return { fresh: false, reason: "revalidation_source_unavailable", defer: true, source: "unavailable" };
    const rows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>;
    const row = rows.find((r) => String(r.debt_id ?? "") === debtId);
    if (!row) return { fresh: false, reason: "obligation_no_longer_exists", defer: false, source: "debt_obligation_state" };
    const cycleStatus = String(row.current_cycle_status ?? "");
    const situation = String(row.situation ?? "");
    if (cycleStatus === "paid" && situation !== "em_atraso") {
      return { fresh: false, reason: "revalidated_obligation_already_paid", defer: false, source: "debt_obligation_state" };
    }
    return { fresh: true, reason: null, defer: false, source: "debt_obligation_state" };
  } catch {
    return { fresh: false, reason: "revalidation_source_unavailable", defer: true, source: "unavailable" };
  }
}

/**
 * Composição final do WhatsApp — agora um único renderizador (`comm_contract.v1`)
 * para mensagem determinística e narrativa: sem fato repetido, uma pergunta só,
 * sem marcador técnico.
 */
export function composeWhatsappBody(title: string, body: string): string {
  return renderWhatsappMessage(title, body).message;
}




export type DispatchOutcome = {
  id: string;
  channel: string;
  status: "delivered" | "queued" | "skipped" | "failed" | "simulated";
  reason?: string;
  title?: string;
  body?: string;
};

export type SuggestionDispatchState = "dispatched" | "deferred" | "awaiting_approval" | "dismissed";

/**
 * Um adiamento de qualquer canal tem precedência sobre uma entrega parcial.
 * Assim, uma notificação criada no app durante o horário silencioso não faz o
 * alerta de WhatsApp desaparecer: a sugestão volta depois para concluir o canal.
 */
export function resolveSuggestionDispatchState(args: {
  anyQueued: boolean;
  deferUntil: string | null;
  awaitingApproval: boolean;
}): SuggestionDispatchState {
  if (args.deferUntil) return "deferred";
  if (args.anyQueued) return "dispatched";
  if (args.awaitingApproval) return "awaiting_approval";
  return "dismissed";
}

export { catalogAllowsChannel };

type TemplateRow = {
  id: string;
  kind: string;
  channel: "app" | "whatsapp";
  title_template: string;
  body_template: string;
  version: number;
  mode?: "fixed" | "ai_framed" | null;
  frame_template?: string | null;
};

async function loadCatalog(sb: SupabaseClient): Promise<Map<string, CatalogEntry>> {
  const { data, error } = await sb.from("communication_catalog")
    .select("kind,active,allowed_channels,requires_manual_approval,default_channels,sensitivity,fallback_policy,min_severity_for_whatsapp");
  if (error) throw new Error(`communication_catalog:${error.message}`);
  const map = new Map<string, CatalogEntry>();
  for (const row of ((data as CatalogEntry[] | null) ?? [])) map.set(row.kind, row);
  return map;
}


async function loadTemplates(sb: SupabaseClient): Promise<Map<string, TemplateRow>> {
  const { data, error } = await sb.from("communication_templates")
    .select("id,kind,channel,title_template,body_template,version,mode,frame_template")
    .eq("active", true);
  if (error) throw new Error(`communication_templates:${error.message}`);
  const map = new Map<string, TemplateRow>();
  for (const row of ((data as TemplateRow[] | null) ?? [])) map.set(`${row.kind}:${row.channel}`, row);
  return map;
}


function notificationType(kind: string): string {
  if (/achievement|celebr|streak|improvement/i.test(kind)) return "achievement";
  if (/goal/i.test(kind)) return "goal_reached";
  if (/bill|recurr|due/i.test(kind)) return "recurrence_due";
  return "system";
}

function primitiveContext(candidate: CommunicationCandidate, actionUrl: string | null): Record<string, string> {
  const values: Record<string, string> = {
    title: candidate.title,
    body: candidate.body,
    kind: candidate.kind,
    severity: candidate.severity,
    dedup_key: candidate.dedup_key,
    action_url: actionUrl ?? "",
  };
  for (const [key, value] of Object.entries((candidate.evidence ?? {}) as Record<string, unknown>)) {
    if (["string", "number", "boolean"].includes(typeof value)) values[key] = String(value);
  }
  return values;
}

export function renderCommunicationTemplate(
  template: Pick<TemplateRow, "title_template" | "body_template" | "mode" | "frame_template"> | null | undefined,
  candidate: CommunicationCandidate,
  actionUrl: string | null,
): { title: string; body: string } {
  if (!template) return { title: candidate.title, body: candidate.body };
  const context = primitiveContext(candidate, actionUrl);
  const render = (value: string) => value
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => context[key] ?? "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/ {2,}/g, " ")
    .trim();
  const rawBody = render(template.body_template) || candidate.body;
  // Moldura editável: o texto do motor (ou a leitura da IA) entra no lugar de {{body}}.
  const frame = String(template.frame_template ?? "").trim();
  const framed = frame
    ? frame
      .replace(/\{\{\s*body\s*\}\}/g, rawBody)
      .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => context[key] ?? "")
      .replace(/[ \t]+\n/g, "\n")
      .trim()
    : rawBody;
  let title = render(template.title_template).slice(0, 100) || candidate.title;
  // Título genérico do template não pode apagar o assunto: se o motor declarou DO QUE se trata e o título do
  // template não o cita, vale o título do motor (que já o nomeia).
  const subject = String((candidate.evidence as any)?.subject ?? "").trim();
  if (subject && !title.toLowerCase().includes(subject.toLowerCase()) && candidate.title.toLowerCase().includes(subject.toLowerCase())) {
    title = candidate.title.slice(0, 100);
  }
  return {
    title,
    body: framed.slice(0, 1800) || candidate.body,
  };
}


async function loadPreferences(sb: SupabaseClient, userId: string): Promise<CommunicationPreferences> {
  const [prefsResp, profileResp, limitsResp] = await Promise.all([
    sb.from("notification_preferences")
      .select("proactive_financial,emotional_checkin,smart_tips,whatsapp_proactive,quiet_start,quiet_end,max_proactive_per_week,max_proactive_per_day,muted_proactive_kinds,timezone,quiet_behavior")
      .eq("user_id", userId).maybeSingle(),
    sb.from("profiles").select("timezone").eq("id", userId).maybeSingle(),
    // Limite global de convivência: vale quando o cliente não personalizou.
    sb.from("proactive_global_limits").select("max_per_day,max_per_week").maybeSingle(),
  ]);
  const { data, error } = prefsResp;
  if (error) throw new Error(`notification_preferences:${error.message}`);

  const globalDay = Number((limitsResp.data as any)?.max_per_day ?? 1);
  const globalWeek = Number((limitsResp.data as any)?.max_per_week ?? 3);

  return {
    proactive_financial: (data as any)?.proactive_financial ?? true,
    emotional_checkin: (data as any)?.emotional_checkin ?? true,
    smart_tips: (data as any)?.smart_tips ?? true,
    whatsapp_proactive: (data as any)?.whatsapp_proactive ?? false,
    quiet_start: (data as any)?.quiet_start ?? "21:00",
    quiet_end: (data as any)?.quiet_end ?? "08:00",
    max_proactive_per_week: Number((data as any)?.max_proactive_per_week ?? globalWeek),
    max_proactive_per_day: Number((data as any)?.max_proactive_per_day ?? globalDay),
    muted_proactive_kinds: Array.isArray((data as any)?.muted_proactive_kinds) ? (data as any).muted_proactive_kinds : [],
    // Fuso: preferência do usuário → perfil → fallback do produto.
    timezone: (data as any)?.timezone ?? (profileResp.data as any)?.timezone ?? null,
    quiet_behavior: (data as any)?.quiet_behavior ?? "defer",
  };

}

/** Configuração de lembretes (cota de cuidado e canais), editável no painel admin. */
async function loadReminderSettings(
  sb: SupabaseClient,
): Promise<{ careQuota: CareQuota; emotionalChannels: string[] }> {
  const { data } = await sb.from("proactive_reminder_settings")
    .select("care_max_per_day,care_max_per_week,emotional_channels").maybeSingle();
  const row = (data ?? {}) as any;
  return {
    careQuota: {
      maxPerDay: Number(row.care_max_per_day ?? DEFAULT_CARE_QUOTA.maxPerDay),
      maxPerWeek: Number(row.care_max_per_week ?? DEFAULT_CARE_QUOTA.maxPerWeek),
    },
    emotionalChannels: Array.isArray(row.emotional_channels) && row.emotional_channels.length
      ? row.emotional_channels.map(String)
      : ["app", "whatsapp"],
  };
}

/** Política de prioridade/piloto (`nino_comm_priority.v1`), editável no admin. */
async function loadCommunicationPolicy(sb: SupabaseClient): Promise<CommunicationPolicySettings> {
  const { data } = await sb.from("communication_policy_settings")
    .select("pilot_mode,high_priority_threshold,critical_priority_threshold,allow_high_priority_override,high_priority_kinds,cap_behavior,quiet_hours_high_priority_behavior,attention_weights,pilot_budget_multiplier")
    .maybeSingle();
  return data ? normalizeCommunicationPolicy(data) : DEFAULT_COMMUNICATION_POLICY;
}


/** Termos proibidos por tipo, do catálogo de narrativa (editável no admin). */
async function loadNarrativeForbiddenTerms(sb: SupabaseClient): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  try {
    const { data } = await sb.from("nino_narrative_catalog")
      .select("kind,forbidden_terms").eq("active", true);
    for (const row of ((data as any[] | null) ?? [])) {
      const terms = Array.isArray(row.forbidden_terms) ? row.forbidden_terms.map(String) : [];
      map.set(String(row.kind), [...(map.get(String(row.kind)) ?? []), ...terms]);
    }
  } catch { /* catálogo indisponível não bloqueia entrega */ }
  return map;
}

async function history(sb: SupabaseClient, userId: string): Promise<DeliveryHistory[]> {
  const { data, error } = await sb.from("communication_deliveries")
    .select("created_at,kind,channel,status,dedup_key")
    .eq("user_id", userId)
    .gte("created_at", new Date(Date.now() - 14 * 86400000).toISOString())
    .order("created_at", { ascending: false }).limit(100);
  if (error) throw new Error(`communication_history:${error.message}`);
  return (data as DeliveryHistory[] | null) ?? [];
}

// home_feed_dedupe.v1 (A5) — o card de prioridade da Home é onde o ciclo fecha (12 "agi" em 66 vistos em 45 dias),
// enquanto as notificações de aviso no sino quase nunca são abertas. O que já está no card não vira também
// notificação no sino; lembretes de recorrência, divisão e metas seguem no sino (não passam por aqui).
export function coveredByHomeFeed(candidate: { dedup_key?: string | null; evidence?: unknown }, feed: Set<string>): boolean {
  if (!feed.size) return false;
  const evidence = (candidate.evidence ?? {}) as Record<string, unknown>;
  const fingerprint = String(evidence.situation_fingerprint ?? candidate.dedup_key ?? "");
  return Boolean(fingerprint) && feed.has(fingerprint);
}

async function loadHomeFeedFingerprints(sb: SupabaseClient, userId: string): Promise<Set<string>> {
  const { data } = await sb.from("nino_priority_feed").select("fingerprint").eq("user_id", userId).limit(20);
  return new Set(((data as Array<{ fingerprint?: string }> | null) ?? []).map((row) => String(row.fingerprint ?? "")).filter(Boolean));
}

// proposed_action.v1 (A2) — o aviso carrega uma ação pronta; o "sim" passa pelo caminho único de confirmação.
// Só com a bandeira da pessoa, só se a conversa do WhatsApp existe e NÃO há outra pendência aberta (nunca atropela um
// lançamento que a pessoa está confirmando).
type PreparedProposal = { action: ProposedAction; conversation_id: string };

async function prepareProposedAction(
  sb: SupabaseClient, userId: string, candidate: { kind: string; evidence?: unknown }, phone: string,
): Promise<PreparedProposal | null> {
  try {
    if (!(await isEnabled("proactive_actions_v1", userId))) return null;
    const evidence = (candidate.evidence ?? {}) as Record<string, unknown>;
    // Pagamento de dívida sai de uma conta: resolve antes de oferecer o "sim" (sem conta, o registro falhava).
    let opts: ProposedActionOptions = {};
    const debt = candidate.kind === "debt_overdue" || candidate.kind === "debt_due_soon" ? debtSignal(evidence) : null;
    if (debt) {
      const resolved = await resolveDebtPaymentAccount(sb, { user_id: userId, debt_id: String(debt.debt_id) });
      opts = { payment_account: resolved.kind === "one" ? resolved.account : null };
    }
    const action = proposeActionFor({ kind: candidate.kind, evidence }, today(), opts);
    if (!action) return null;
    const { data: conversation } = await sb.from("conversations")
      .select("id").eq("user_id", userId).eq("phone_e164", phone).maybeSingle();
    const conversationId = (conversation as { id?: string } | null)?.id;
    if (!conversationId) return null;
    const { data: open } = await sb.from("pending_confirmations")
      .select("id").eq("conversation_id", conversationId).eq("status", "pending")
      .gt("expires_at", new Date().toISOString()).limit(1);
    if (Array.isArray(open) && open.length) return null;
    return { action, conversation_id: conversationId };
  } catch {
    return null;
  }
}

async function createProposedDraft(
  sb: SupabaseClient, userId: string, proposal: PreparedProposal, suggestionId: string, kind: string,
): Promise<string | null> {
  const { data, error } = await sb.rpc("agent_upsert_draft", {
    p_user_id: userId,
    p_conversation_id: proposal.conversation_id,
    p_kind: proposal.action.confirmation_kind,
    p_payload: {
      ...proposal.action.payload,
      evidence_ref: { suggestion_id: suggestionId, channel: "whatsapp", kind, version: proposal.action.version },
    },
    p_summary: proposal.action.summary,
    p_ttl_minutes: proposal.action.expires_hours * 60,
  });
  if (error || !data) return null;
  return String(data);
}

async function record(sb: SupabaseClient, args: {
  user_id: string;
  suggestion_id: string;
  kind: string;
  channel: string;
  status: string;
  reason?: string;
  dedup_key?: string;
  evidence?: unknown;
  block_context?: Record<string, unknown>;
  narrative?: NarrativeResult | null;
}) {
  const narrative = args.narrative ?? null;
  const { error } = await sb.from("communication_deliveries").upsert({
    narrative_mode: narrative?.mode ?? null,
    narrative_model: narrative?.model ?? null,
    narrative_body: narrative?.narrative_body ?? null,
    guard_status: narrative ? (narrative.guard ? (narrative.guard.ok ? "passed" : "blocked") : "not_run") : null,
    fallback_reason: narrative?.fallback_reason ?? null,
    narrative_latency_ms: narrative?.latency_ms ?? null,
    evidence_pack_version: narrative ? NARRATIVE_EVIDENCE_PACK_VERSION : null,
    user_id: args.user_id,
    suggestion_id: args.suggestion_id,
    kind: args.kind,
    channel: args.channel,
    status: args.status,
    reason: args.reason ?? null,
    dedup_key: args.dedup_key ?? null,
    logical_dedup_key: args.dedup_key ? communicationTopicKey({
      userId: args.user_id,
      kind: args.kind,
      dedupKey: args.dedup_key,
      evidence: (args.evidence ?? {}) as Record<string, unknown>,
    }) : null,

    evidence: args.evidence ?? {},
    cost_usd: 0,
    block_context: withPillarContext(args.block_context, args.kind),
    delivered_at: args.status === "delivered" ? new Date().toISOString() : null,
  }, { onConflict: "suggestion_id,channel" });
  if (error) throw new Error(`communication_delivery:${error.message}`);
}

/** Renda operacional dos últimos 30 dias — base do piso de materialidade. */
async function loadMonthlyIncome(sb: SupabaseClient, userId: string): Promise<number | null> {
  const from = shift(today(), -30);
  const { data, error } = await sb.from("transactions")
    .select("amount")
    .eq("user_id", userId).eq("status", "confirmed").eq("type", "income")
    .eq("movement_kind", "transaction")
    .gte("occurred_at", from).limit(500);
  if (error) return null;
  const total = ((data as Array<{ amount: number }> | null) ?? [])
    .reduce((sum, row) => sum + Math.abs(Number(row.amount) || 0), 0);
  return total > 0 ? total : null;
}

export type KindLearning = { dismissals: number; actions: number; false_positives: number };

/** Aprendizado por tipo: o que o usuário descarta perde vez; o que ele usa ganha. */
async function loadKindLearning(sb: SupabaseClient, userId: string): Promise<Map<string, KindLearning>> {
  const map = new Map<string, KindLearning>();
  const { data, error } = await sb.from("insight_kind_learning")
    .select("kind,dismissals,actions,false_positives")
    .eq("user_id", userId);
  if (error) return map;
  for (const row of ((data as Array<{ kind: string } & KindLearning> | null) ?? [])) {
    map.set(row.kind, {
      dismissals: Number(row.dismissals) || 0,
      actions: Number(row.actions) || 0,
      false_positives: Number(row.false_positives) || 0,
    });
  }
  return map;
}

export async function dispatchSuggestions(
  sb: SupabaseClient,
  userId: string,
  opts: {
    channel?: "app" | "whatsapp";
    channels?: Array<"app" | "whatsapp">;
    max?: number;
    dryRun?: boolean;
  } = {},
): Promise<DispatchOutcome[]> {
  const nowIso = new Date().toISOString();
  const columns = "id,user_id,channel_ready,kind,title,body,severity,dedup_key,action,evidence";
  const limit = opts.max ?? 5;
  // A fila é lida com folga: a escolha de quem fala é por valor, não por FIFO.
  const poolSize = Math.max(limit * 6, 60);
  const [pendingResp, deferredResp] = await Promise.all([
    sb.from("pending_proactive_suggestions").select(columns)
      .eq("user_id", userId).eq("status", "pending")
      .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
      .order("created_at", { ascending: true }).limit(poolSize),
    // Adiadas voltam à fila quando a janela de silêncio/cap expira.
    sb.from("pending_proactive_suggestions").select(columns)
      .eq("user_id", userId).eq("status", "deferred")
      .lte("next_attempt_at", nowIso)
      .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
      .order("next_attempt_at", { ascending: true }).limit(poolSize),
  ]);
  const error = pendingResp.error ?? deferredResp.error;
  if (error) throw new Error(`pending_suggestions:${error.message}`);

  const deferredIds = ((deferredResp.data as any[] | null) ?? []).map((row) => row.id);
  if (deferredIds.length > 0 && opts.dryRun !== true) {
    await sb.from("pending_proactive_suggestions")
      .update({ status: "pending", next_attempt_at: null, defer_reason: null })
      .in("id", deferredIds);
  }

  const pool = [
    ...(((pendingResp.data as any[] | null) ?? [])),
    ...(((deferredResp.data as any[] | null) ?? [])),
  ] as CommunicationCandidate[];

  const [prefs, recent, catalog, templates, monthlyIncome, learning, reminderSettings, globalCommPolicy] = await Promise.all([
    loadPreferences(sb, userId),
    history(sb, userId),
    loadCatalog(sb),
    loadTemplates(sb),
    loadMonthlyIncome(sb, userId),
    loadKindLearning(sb, userId),
    loadReminderSettings(sb),
    loadCommunicationPolicy(sb),
  ]);
  const { careQuota, emotionalChannels } = reminderSettings;
  // Fase piloto restrita: quem está fora da lista mantém a política conservadora.
  const commPolicy = policyForUser(globalCommPolicy, userId);
  // comm_pyramid.v1 — por usuário; sem a flag a política é exatamente a anterior.
  const pyramidOn = await isEnabled("comm_pyramid_v1", userId).catch(() => false);

  const dryRunEarly = opts.dryRun === true;
  // `nino_narrative.v1` — camada de linguagem sobre evidência canônica.
  const narrativeEnabled = !dryRunEarly && await isEnabled("narrative_layer_v1", userId).catch(() => false);
  const [narrativeContext, narrativeForbidden] = narrativeEnabled
    ? await Promise.all([loadNarrativeContext(sb, userId), loadNarrativeForbiddenTerms(sb)])
    : [[] as Awaited<ReturnType<typeof loadNarrativeContext>>, new Map<string, string[]>()];
  const results: DispatchOutcome[] = [];
  const ranked = rankInsights(pool, (row) => {
    const evidence = (row.evidence ?? {}) as Record<string, unknown>;
    const stats = learning.get(row.kind);
    return {
      kind: row.kind,
      severity: String(row.severity),
      confidence: Number(evidence.confidence ?? 0.7),
      impactAmount: Number(evidence.impact_amount ?? evidence.amount ?? 0),
      monthlyIncome,
      daysUntilEvent: evidence.days_until_event == null ? null : Number(evidence.days_until_event),
      actionable: Boolean((row as any).action),
      dismissals: stats?.dismissals ?? 0,
      actions: stats?.actions ?? 0,
      falsePositives: stats?.false_positives ?? 0,
    };
  });

  // Coerência: um assunto lógico por rodada; ruído sem materialidade não fala.
  const rows: CommunicationCandidate[] = [];
  const seenTopics = new Set<string>();
  for (const { item, value } of ranked) {
    const evidence = (item.evidence ?? {}) as Record<string, unknown>;
    const topic = communicationTopicKey({
      userId,
      kind: item.kind,
      dedupKey: item.dedup_key,
      evidence,
    });
    const drop = value.muted
      ? "muted_by_learning"
      : seenTopics.has(topic)
      ? "topic_already_selected"
      : !meetsMateriality({
        kind: item.kind,
        severity: String(item.severity),
        impactAmount: Number(evidence.impact_amount ?? evidence.amount ?? 0),
        monthlyIncome,
        daysUntilEvent: evidence.days_until_event == null ? null : Number(evidence.days_until_event),
      }) && !isAppTaskKind(item.kind) && !isCareKind(item.kind) && !isHabitKind(item.kind)
      ? "below_materiality"
      : null;
    if (drop) {
      if (!dryRunEarly) {
        await record(sb, {
          user_id: userId, suggestion_id: item.id, kind: item.kind, channel: "app",
          status: "suppressed", reason: drop, dedup_key: item.dedup_key,
          evidence: item.evidence, block_context: { policy_reason: drop, value_score: value.score },
        });
        // Barrada de vez: sai da fila. Se continuasse "pending", as mais antigas ocupariam sempre a janela de
        // leitura (as N primeiras) e as novas nunca seriam avaliadas. Assunto que volta a importar chega como
        // item novo (a chave inclui a data/período).
        await sb.from("pending_proactive_suggestions")
          .update({ status: "dismissed", dismissed_at: new Date().toISOString(), next_attempt_at: null, defer_reason: null })
          .eq("id", item.id).eq("status", "pending");
      }
      results.push({ id: item.id, channel: "app", status: "skipped", reason: drop });
      continue;
    }
    seenTopics.add(topic);
    (item as any).value_score = value.score;
    // O score real chega à política: `priority_score` do ranking determinístico
    // quando existe, senão o valor calculado nesta rodada.
    item.evidence = { ...(item.evidence ?? {}), value_score: value.score };
    rows.push(item);
    if (rows.length >= limit) break;
  }
  const rollout: Array<"app" | "whatsapp"> = opts.channels?.length ? opts.channels : ["app", "whatsapp"];
  const targets: Array<"app" | "whatsapp"> = opts.channel ? [opts.channel] : ["app", "whatsapp"];
  const dryRun = dryRunEarly;
  const homeFeed = await isEnabled("home_feed_dedupe_v1", userId).catch(() => false)
    ? await loadHomeFeedFingerprints(sb, userId).catch(() => new Set<string>())
    : new Set<string>();

  const { data: link, error: linkError } = await sb.from("whatsapp_links")
    .select("phone_e164").eq("user_id", userId).eq("status", "active")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (linkError) throw new Error(`whatsapp_link:${linkError.message}`);

  for (const candidate of rows) {
    let anyQueued = false;
    let deferUntil: string | null = null;
    let deferReason: string | null = null;
    let awaitingApproval = false;
    for (const target of targets) {
      const entry = catalog.get(candidate.kind);
      const catalogGate = catalogAllowsChannel(entry, target, String(candidate.severity));
      const reminderChannelBlocked = candidate.kind === "emotional_checkin_due"
        && !emotionalChannels.includes(target);
      const gate = reminderChannelBlocked
        ? "reminder_channel_disabled"
        : !rollout.includes(target)
        ? "rollout_channel_disabled"
        : !catalogGate.ok
        ? catalogGate.reason!
        : entry?.requires_manual_approval && (candidate as unknown as { approved_at?: string }).approved_at == null
        ? "awaiting_manual_approval"
        // F4: sem vínculo ativo não há entrega WhatsApp possível — barra ANTES de
        // política/template/narrativa (evita custo de LLM em mensagem que nunca sai).
        : target === "whatsapp" && !(link as any)?.phone_e164
        ? "no_active_whatsapp_link"
        : target === "app" && coveredByHomeFeed(candidate, homeFeed)
        ? "covered_by_home_feed"
        : null;
      if (gate) {
        if (gate === "awaiting_manual_approval") awaitingApproval = true;
        if (!dryRun) {
          await record(sb, {
            user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
            status: "suppressed", reason: gate, dedup_key: candidate.dedup_key,
            evidence: candidate.evidence, block_context: { policy_reason: gate, target },
          });
        }
        results.push({ id: candidate.id, channel: target, status: "skipped", reason: gate });
        continue;
      }


      const decision = decideCommunication({
        candidate, target, preferences: prefs, history: recent, careQuota, policy: commPolicy, pyramid: pyramidOn,
      });
      const policyContext = {
        policy_version: NINO_COMM_PRIORITY_VERSION,
        priority_score: decision.priority_score ?? candidatePriorityScore(candidate),
        priority_band: decision.priority_band ?? null,
        cap_override: Boolean(decision.cap_override),
        cap_original_reason: decision.cap_original_reason ?? null,
        pilot_mode: commPolicy.pilot_mode,
        attention_weights: commPolicy.attention_weights,
      };
      if (!decision.allowed) {
        if (decision.temporary) {
          // Bloqueio temporário: adia, não descarta.
          deferReason = decision.reason;
          deferUntil = decision.retryAt ?? new Date(Date.now() + 3_600_000).toISOString();
        }
        if (!dryRun) {
          await record(sb, {
            user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
            status: "suppressed", reason: decision.reason, dedup_key: candidate.dedup_key,
            evidence: candidate.evidence,
            block_context: {
              policy_reason: decision.reason, target, temporary: Boolean(decision.temporary),
              ...policyContext,
            },
          });
        }
        results.push({ id: candidate.id, channel: target, status: "skipped", reason: decision.reason });
        continue;
      }
      if (decision.cap_override && !dryRun) {
        // Aprendizado: mensagem que furou o cap fica marcada para avaliação.
        await sb.from("nino_learning_events").insert({
          user_id: userId,
          event_type: "communication_cap_override",
          source: "communication_dispatcher",
          signal: decision.cap_original_reason ?? "frequency_cap",
          subject_key: candidate.dedup_key,
          confidence: 0.9,
          dedup_key: `cap_override:${candidate.id}:${target}`,
          metadata: { ...policyContext, kind: candidate.kind, channel: target },
        });
      }



      const actionUrl = typeof candidate.action?.route === "string" ? candidate.action.route : null;
      const template = templates.get(`${candidate.kind}:${target}`);
      const renderedRaw = renderCommunicationTemplate(template, candidate, actionUrl);
      // A moldura comportamental chega à mensagem REAL: princípio e estratégia
      // definem a abordagem; se o texto renderizado inventar valor, percentual
      // ou moralizar, volta ao corpo determinístico do motor.
      const instruction = instructionFromEvidence(candidate.evidence);
      const behavioral = applyCommunicationInstruction({
        renderedBody: renderedRaw.body,
        deterministicBody: String(
          (candidate.evidence as any)?.deterministic_body ?? candidate.body ?? renderedRaw.body,
        ),
        instruction,
      });
      const rendered = { title: renderedRaw.title, body: behavioral.body };
      // Mensagens que trazem o próprio layout de WhatsApp (negrito, emoji, convite de
      // resposta) no `evidence.whatsapp`: o app segue com o texto simples do `body`.
      if (target === "whatsapp") {
        const wa = (candidate.evidence as any)?.whatsapp;
        if (wa && typeof wa.body === "string" && wa.body.trim()) {
          rendered.body = wa.body;
          if (typeof wa.title === "string" && wa.title.trim()) rendered.title = wa.title;
        }
      }

      // Narrativa: o texto determinístico do motor é reescrito como leitura de
      // assessor. Guarda reprovada, IA indisponível ou tipo operacional →
      // segue exatamente o corpo determinístico.
      let narrative: NarrativeResult | null = null;
      const eligibility = narrativeEligibility(candidate.kind);
      if (narrativeEnabled && eligibility.eligible) {
        const subjectKey = subjectKeyOf(candidate as any);
        const pack = buildNarrativeEvidencePack({
          kind: candidate.kind,
          severity: candidate.severity,
          title: rendered.title,
          body: rendered.body,
          evidence: {
            ...((candidate.evidence ?? {}) as Record<string, unknown>),
            deterministic_body: rendered.body,
          },
        }, {
          userContext: narrativeContext
            .filter((c) => c.subject_key === "global" || c.subject_key === subjectKey)
            .map((c) => c.statement),
        });
        const recentSameSubject = recent.filter((h) => h.kind === candidate.kind).length;
        narrative = await composeNarrative({
          sb, userId, pack, rules: eligibility.rules,
          channel: target === "whatsapp" ? "whatsapp" : "app",
          subjectKey, recentSameSubject,
          forbiddenTerms: narrativeForbidden.get(candidate.kind) ?? [],
          functionName: "communication-dispatcher-v3",
        }).catch(() => null);
        if (narrative?.mode === "narrative" && narrative.body.trim()) {
          rendered.body = narrative.body.trim();
        }
      }

      // comm_contract.v1 — contrato final: sem fato repetido, uma pergunta só,
      // sem marcador técnico. Vale para app e WhatsApp, texto determinístico
      // ou narrativo.
      const contract = applyMessageContract(rendered.title, rendered.body);
      rendered.title = contract.title;
      rendered.body = contract.body;

      if (dryRun) {
        results.push({
          id: candidate.id,
          channel: target,
          status: "simulated",
          reason: template ? `template_v${template.version}` : "deterministic_fallback",
          title: rendered.title,
          body: target === "whatsapp"
            ? renderWhatsappMessage(rendered.title, rendered.body).message
            : rendered.body,
        });
        continue;
      }

      const freshness = await revalidateBeforeSend(sb, userId, candidate);
      if (!freshness.fresh) {
        // Fonte canônica indisponível: adia e tenta de novo. Nunca envia
        // cobrança sem validar a obrigação.
        if (freshness.defer) deferUntil = deferUntil ?? new Date(Date.now() + 1_800_000).toISOString();
        await record(sb, {
          user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
          status: "suppressed", reason: freshness.reason ?? "revalidated_stale",
          dedup_key: candidate.dedup_key, evidence: candidate.evidence,
          block_context: {
            policy_reason: freshness.reason ?? "revalidated_stale",
            target,
            revalidation_source: freshness.source,
            debt_id: canonicalDebtId(candidate.evidence),
            ...policyContext,
          },
        });
        results.push({ id: candidate.id, channel: target, status: "skipped", reason: freshness.reason ?? "revalidated_stale" });
        continue;
      }

      try {
        if (target === "app") {
          const logicalKey = communicationTopicKey({
            userId,
            kind: candidate.kind,
            dedupKey: candidate.dedup_key,
            evidence: (candidate.evidence ?? {}) as Record<string, unknown>,
          });
          // Mesmo assunto já comunicado (ex.: relatório inteligente do período)
          // não gera segunda notificação, mesmo com dedup_key de superfície
          // diferente.
          const { data: alreadyCommunicated } = await sb.from("notifications")
            .select("id").eq("user_id", userId).eq("logical_dedup_key", logicalKey).maybeSingle();
          if (alreadyCommunicated) {
            await record(sb, {
              user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
              status: "suppressed", reason: "logical_duplicate",
              dedup_key: candidate.dedup_key, evidence: candidate.evidence,
              block_context: { policy_reason: "logical_duplicate", logical_dedup_key: logicalKey },
            });
            results.push({ id: candidate.id, channel: target, status: "skipped", reason: "logical_duplicate" });
            continue;
          }
          const { error: notificationError } = await sb.from("notifications").upsert({
            user_id: userId,
            type: notificationType(candidate.kind),
            title: rendered.title,
            body: rendered.body,
            action_url: actionUrl,
            dedup_key: `proactive:${candidate.dedup_key}`,
            logical_dedup_key: logicalKey,
          }, { onConflict: "user_id,dedup_key" });
          if (notificationError) throw notificationError;
          await record(sb, {
            user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
            status: "delivered", reason: template ? `in_app_template_v${template.version}` : "in_app_notification_created",
            dedup_key: candidate.dedup_key, evidence: candidate.evidence,
            block_context: policyContext, narrative,
          });
          // Verdade de entrega: só aqui o follow-up de mudança vira check-in.
          await confirmChangeFollowupDelivery(sb, userId, {
            suggestion_id: candidate.id,
            evidence: (candidate.evidence ?? {}) as Record<string, unknown>,
            channel: target,
            communication_kind: candidate.kind,
          }).catch(() => undefined);
          anyQueued = true;
          results.push({ id: candidate.id, channel: target, status: "delivered", title: rendered.title, body: rendered.body });


        } else {
          if (!(link as any)?.phone_e164) {
            await record(sb, {
              user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
              status: "suppressed", reason: "no_active_whatsapp_link",
              dedup_key: candidate.dedup_key, evidence: candidate.evidence,
              block_context: { policy_reason: "no_active_whatsapp_link", target },
            });
            results.push({ id: candidate.id, channel: target, status: "skipped", reason: "no_active_whatsapp_link" });
            continue;
          }
          // A2: rascunho criado ANTES do envio; se o envio não sair, o rascunho é cancelado (nunca pede "sim" à toa).
          const prepared = await prepareProposedAction(sb, userId, candidate, (link as any).phone_e164);
          const draftId = prepared ? await createProposedDraft(sb, userId, prepared, candidate.id, candidate.kind) : null;
          const proposal = draftId ? prepared : null;
          const cancelDraft = async () => {
            if (draftId) await sb.from("pending_confirmations").update({ status: "cancelled" }).eq("id", draftId).eq("status", "pending");
          };
          const whatsapp = renderWhatsappMessage(
            rendered.title,
            proposal ? `${rendered.body}\n\n${proposal.action.confirm_text}` : rendered.body,
          );
          const { error: outboundError } = await sb.from("outbound_messages").insert({
            user_id: userId,
            to_phone: (link as any).phone_e164,
            body: whatsapp.message,
            provider: "waha",
            status: "queued",
            kind: "proactive",
            channel: "whatsapp",
             idempotency_key: `proactive:${communicationTopicKey({ userId, kind: candidate.kind, dedupKey: candidate.dedup_key, evidence: (candidate.evidence ?? {}) as Record<string, unknown> })}:whatsapp`,
            context_type: "proactive_suggestion",
            context_id: candidate.id,
            surface: "whatsapp",
            feature: "proactive_communication",
            metadata: {
              suggestion_kind: candidate.kind,
              severity: candidate.severity,
              evidence: candidate.evidence,
              template_id: template?.id ?? null,
              template_version: template?.version ?? null,
              // Observabilidade do contrato de comunicação.
              contract_version: COMM_CONTRACT_VERSION,
              source_title: candidate.title,
              source_body: candidate.body,
              rendered_title: rendered.title,
              rendered_body: rendered.body,
              final_message: whatsapp.message,
              guards_applied: [...contract.guards, ...whatsapp.guards],
              canonical_source: (candidate.evidence as any)?.canonical_source ?? null,
              revalidation_source: freshness.source,
              debt_id: canonicalDebtId(candidate.evidence),
              narrative_mode: narrative?.mode ?? "deterministic",
              proposed_action: proposal ? { action_kind: proposal.action.action_kind, pending_confirmation_id: draftId } : null,
            },
          });
          if (outboundError) await cancelDraft();
          if (outboundError?.code === "23505") {
            await record(sb, {
              user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
              status: "suppressed", reason: "logical_duplicate",
              dedup_key: candidate.dedup_key, evidence: candidate.evidence,
              block_context: {
                policy_reason: "logical_duplicate",
                logical_dedup_key: communicationTopicKey({
                  userId,
                  kind: candidate.kind,
                  dedupKey: candidate.dedup_key,
                  evidence: (candidate.evidence ?? {}) as Record<string, unknown>,
                }),
              },
            });
            results.push({ id: candidate.id, channel: target, status: "skipped", reason: "logical_duplicate" });
            continue;
          }
          if (outboundError) throw outboundError;
          await record(sb, {
            user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
            status: "queued", reason: template ? `whatsapp_template_v${template.version}` : "whatsapp_queued",
            dedup_key: candidate.dedup_key, evidence: candidate.evidence,
            block_context: policyContext, narrative,
          });
          anyQueued = true;
          results.push({ id: candidate.id, channel: target, status: "queued", title: rendered.title, body: rendered.body });
        }
      } catch (caught) {
        const reason = String((caught as Error).message).slice(0, 160);
        await record(sb, {
          user_id: userId, suggestion_id: candidate.id, kind: candidate.kind, channel: target,
          status: "failed", reason, dedup_key: candidate.dedup_key, evidence: candidate.evidence,
        });
        results.push({ id: candidate.id, channel: target, status: "failed", reason });
      }
    }

    if (!dryRun) {
      // Adiada ≠ descartada ≠ aguardando aprovação: cada estado tem retorno próprio.
      const nextStatus = resolveSuggestionDispatchState({ anyQueued, deferUntil, awaitingApproval });
      await sb.from("pending_proactive_suggestions").update({
        status: nextStatus,
        dispatched_at: anyQueued ? new Date().toISOString() : null,
        dismissed_at: nextStatus === "dismissed" ? new Date().toISOString() : null,
        next_attempt_at: nextStatus === "deferred" ? deferUntil : null,
        defer_reason: nextStatus === "deferred" ? deferReason : null,
         logical_dedup_key: communicationTopicKey({
           userId,
           kind: candidate.kind,
           dedupKey: candidate.dedup_key,
           evidence: (candidate.evidence ?? {}) as Record<string, unknown>,
         }),
      }).eq("id", candidate.id).eq("status", "pending");
    }

  }
  return results;
}
