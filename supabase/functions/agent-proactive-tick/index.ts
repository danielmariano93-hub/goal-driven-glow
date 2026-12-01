// Edge Function: agent-proactive-tick
// Motor único de comunicação proativa: perfil → comportamento → revisões →
// scan → dispatch, com rollout por canal, simulação e telemetria.
//
// Autorização aceita três modos:
//  1. x-cron-secret (INTERNAL_CRON_SECRET ou CRON_SECRET) — cron/admin;
//  2. Bearer de admin de plataforma;
//  3. Bearer de usuário comum com { self: true } — processa apenas a si mesmo.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { corsHeaders, json } from "../_shared/cors.ts";
import { httpContext } from "../_shared/http.ts";
import { scanUser } from "../_shared/agent/core/ProactiveEngineV2.ts";
import { syncDiagnosisSuggestions } from "../_shared/intelligence/diagnosisToCommunication.ts";
import { recomputeProfile } from "../_shared/agent/core/UserProfile.ts";
import { dispatchSuggestions } from "../_shared/agent/core/NotificationDispatcher.ts";
import { markProactiveScan, selectProactiveUserIds } from "../_shared/intelligence/proactiveAudience.ts";
import { loadProactiveWhatsappCadence } from "../_shared/intelligence/proactiveWhatsappCadence.ts";
import { refreshBehaviorHypotheses } from "../_shared/agent/core/BehaviorService.ts";
import { generateAdvisorReviews } from "../_shared/agent/core/AdvisorReviewServiceV2.ts";
import { runMultiFinanceProactive, type MultiFinanceRunResult } from "../_shared/proactive/pipeline.ts";
import { safeEqual } from "../_shared/security/secrets.ts";
import { isEnabled } from "../_shared/agent/core/FeatureFlags.ts";
import { closeDeliveryOutcomes } from "../_shared/proactive/deliveryOutcomes.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRET = Deno.env.get("INTERNAL_CRON_SECRET")
  ?? Deno.env.get("CRON_SECRET")
  ?? "";

type Stage = "profile" | "behavior" | "advisor" | "proactive";
const ALL_STAGES: Stage[] = ["profile", "behavior", "advisor", "proactive"];

function stageError(stage: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${stage}:${message}`.slice(0, 160);
}

// deno-lint-ignore no-explicit-any
function normalizeChannels(value: any): Array<"app" | "whatsapp"> {
  const list = Array.isArray(value) ? value : ["app"];
  const out = list.filter((c: unknown) => c === "app" || c === "whatsapp") as Array<"app" | "whatsapp">;
  return out.length > 0 ? out : ["app"];
}

// Experimentos automáticos precisam avançar mesmo quando o usuário não abre a
// tela de Evolução. O tick usa a service role e chama o RPC canônico; assim a
// mesma regra de medição vale no app e no background, e uma conclusão pode
// entrar no dispatcher proativo na própria rodada.
// deno-lint-ignore no-explicit-any
async function refreshActiveBehaviorExperiments(sb: any, userId: string): Promise<{ refreshed: number; errors: string[] }> {
  const { data, error } = await sb.from("behavior_experiments")
    .select("id")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("started_at", { ascending: true })
    .limit(25);
  if (error) throw error;

  const rows = Array.isArray(data) ? data : [];
  if (rows.length === 0) return { refreshed: 0, errors: [] };

  const settled = await Promise.allSettled(rows.map((row: { id: string }) =>
    sb.rpc("behavior_experiment_refresh", { p_experiment_id: row.id })
  ));

  let refreshed = 0;
  const errors: string[] = [];
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      errors.push(stageError("behavior_experiment", result.reason));
      return;
    }
    const value = result.value as { error?: unknown };
    if (value?.error) {
      errors.push(stageError(`behavior_experiment:${rows[index]?.id ?? "unknown"}`, value.error));
      return;
    }
    refreshed += 1;
  });
  return { refreshed, errors };
}

Deno.serve(async (req) => {
  const h = httpContext("agent-proactive-tick", req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return h.fail("method_not_allowed", 405);

  const startedAt = Date.now();
  const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });

  // deno-lint-ignore no-explicit-any
  let body: any = {};
  try { body = await req.json(); } catch { /* ignore */ }

  const cron = req.headers.get("x-cron-secret") ?? "";
  const bearer = req.headers.get("Authorization") ?? "";
  let authorised = CRON_SECRET !== "" && safeEqual(cron, CRON_SECRET);
  let isAdmin = authorised;
  let selfUserId: string | null = null;

  if (!authorised && bearer.startsWith("Bearer ")) {
    const sbAuth = createClient(SUPABASE_URL, SERVICE_ROLE, {
      global: { headers: { Authorization: bearer } }, auth: { persistSession: false },
    });
    const { data } = await sbAuth.auth.getUser();
    const uid = data?.user?.id;
    if (uid) {
      const { data: admin } = await sb.from("platform_admins")
        .select("active").eq("user_id", uid).maybeSingle();
      // deno-lint-ignore no-explicit-any
      if (admin && (admin as any).active) {
        authorised = true;
        isAdmin = true;
      } else if (body?.self === true) {
        authorised = true;
        selfUserId = uid;
      }
    }
  }
  if (!authorised) return h.fail("unauthorized", 401);

  const { data: settingsRow } = await sb.from("agent_settings")
    .select("proactive_enabled,proactive_channels,proactive_rollout_user_ids")
    .eq("id", 1).maybeSingle();
  // deno-lint-ignore no-explicit-any
  const settings = (settingsRow as any) ?? {};
  const channels = normalizeChannels(settings.proactive_channels);
  const rolloutIds: string[] = Array.isArray(settings.proactive_rollout_user_ids)
    ? settings.proactive_rollout_user_ids.map(String)
    : [];

  const dryRun = body?.dry_run === true;
  const stages: Stage[] = Array.isArray(body?.only) && body.only.length > 0
    ? ALL_STAGES.filter((stage) => body.only.includes(stage))
    : ALL_STAGES;

  // Usuário final só pode processar a si mesmo e sem WhatsApp.
  const selfMode = selfUserId !== null;
  const effectiveChannels: Array<"app" | "whatsapp"> = selfMode ? ["app"] : channels;

  if (!settings.proactive_enabled && body?.force !== true && !selfMode) {
    return h.ok({
      ok: true, disabled: true, reason: "proactive_enabled_is_false",
      scanned: 0, channels, results: [],
    });
  }

  let userIds: string[] = [];
  if (selfMode) {
    userIds = [selfUserId!];
  } else if (body?.user_id) {
    userIds = [String(body.user_id)];
  } else if (rolloutIds.length > 0) {
    userIds = rolloutIds.slice(0, Number(body?.limit) || 100);
  } else {
    userIds = await selectProactiveUserIds(sb, {
      limit: Number(body?.limit) || 25,
      activityDays: 60,
      onboardingDays: 45,
    });
  }

  const results: Array<{
    user_id: string;
    suggestions: number;
    deliveries: number;
    behavior_hypotheses: number;
    behavior_experiments_refreshed: number;
    advisor_reviews: number;
    advisor_skipped?: unknown;
    cadence_deferred_until?: string | null;
    multi_finance?: MultiFinanceRunResult | null;
    preview?: Array<{
      kind: string;
      channel_ready: string;
      title: string;
      body: string;
      dedup_key: string;
      evidence: Record<string, unknown>;
    }>;
    errors: string[];
  }> = [];

  for (const uid of userIds) {
    const errors: string[] = [];
    let suggestions = 0, deliveries = 0, behaviorHypotheses = 0, behaviorExperimentsRefreshed = 0, advisorReviews = 0;
    let advisorSkipped: unknown = undefined;
    let cadenceDeferredUntil: string | null = null;
    let preview: Array<{ kind: string; channel_ready: string; title: string; body: string; dedup_key: string; evidence: Record<string, unknown> }> = [];
    let multiFinance: MultiFinanceRunResult | null = null;

    if (!dryRun && stages.includes("profile")) {
      try {
        await recomputeProfile(sb, uid);
      } catch (error) {
        errors.push(stageError("profile", error));
      }
    }

    const tasks: Array<Promise<unknown>> = [];
    if (!dryRun && stages.includes("behavior")) tasks.push(refreshBehaviorHypotheses(sb, uid));
    if (!dryRun && stages.includes("advisor")) tasks.push(generateAdvisorReviews(sb, uid));
    const settled = await Promise.allSettled(tasks);
    let cursor = 0;

    if (!dryRun && stages.includes("behavior")) {
      const behaviorResult = settled[cursor++];
      if (behaviorResult?.status === "fulfilled") {
        behaviorHypotheses = (behaviorResult.value as { persisted: number }).persisted;
      } else if (behaviorResult) {
        errors.push(stageError("behavior", behaviorResult.reason));
      }

      try {
        const experimentResult = await refreshActiveBehaviorExperiments(sb, uid);
        behaviorExperimentsRefreshed = experimentResult.refreshed;
        errors.push(...experimentResult.errors);
      } catch (error) {
        errors.push(stageError("behavior_experiments", error));
      }
    }

    if (!dryRun && stages.includes("advisor")) {
      const reviewsResult = settled[cursor++];
      if (reviewsResult?.status === "fulfilled") {
        const value = reviewsResult.value as { weekly: number; monthly: number; skipped?: unknown };
        advisorReviews = value.weekly + value.monthly;
        advisorSkipped = value.skipped;
      } else if (reviewsResult) {
        errors.push(stageError("advisor", reviewsResult.reason));
      }
    }

    if (stages.includes("proactive")) {
      try {
        // Fonte única de conteúdo financeiro: o diagnóstico canônico. O motor
        // legado permanece apenas para sinais operacionais e de engajamento.
        const fromDiagnosis = await syncDiagnosisSuggestions(sb, uid, { persist: !dryRun });
        const generated = await scanUser(sb, uid, { persist: !dryRun, maxSuggestions: 8 });
        // Camada multi-financeira: cruza domínios (fatura × caixa × metas ×
        // compromissos) e decide quem merece a cota de atenção do usuário.
        try {
          multiFinance = await runMultiFinanceProactive(sb, uid, {
            persist: !dryRun,
            channels: effectiveChannels,
          });
        } catch (error) {
          errors.push(stageError("multifinance", error));
        }
        suggestions = generated.length + fromDiagnosis.length + (multiFinance?.delivered_candidates ?? 0);
        if (dryRun) {
          preview = [...fromDiagnosis, ...generated].map((item) => ({
            kind: item.kind,
            channel_ready: item.channel_ready,
            title: item.title,
            body: item.body,
            dedup_key: item.dedup_key,
            evidence: item.evidence,
          }));
        } else {
          const cadence = effectiveChannels.includes("whatsapp")
            ? await loadProactiveWhatsappCadence(sb, uid)
            : { allowed: true, retryAt: null };
          if (!cadence.allowed) {
            cadenceDeferredUntil = cadence.retryAt;
          } else {
            // Uma rodada libera no máximo uma comunicação lógica por usuário.
            // O restante permanece na fila e será reavaliado no próximo tick.
            const dispatched = await dispatchSuggestions(sb, uid, {
              max: 1,
              channels: effectiveChannels,
            });
            deliveries = dispatched.filter((d) => d.status === "delivered" || d.status === "queued").length;
            errors.push(...dispatched
              .filter((d) => d.status === "failed")
              .map((d) => stageError("dispatch", d.reason ?? "dispatch_failed")));
          }
        }
      } catch (error) {
        errors.push(stageError("proactive", error));
      }
    }

    results.push({
      user_id: uid,
      suggestions,
      deliveries,
      behavior_hypotheses: behaviorHypotheses,
      behavior_experiments_refreshed: behaviorExperimentsRefreshed,
      advisor_reviews: advisorReviews,
      advisor_skipped: advisorSkipped,
      cadence_deferred_until: cadenceDeferredUntil,
      multi_finance: multiFinance,
      preview,
      errors,
    });
  }

  // delivery_outcome.v1 — uma vez por dia (07h UTC = 04h em São Paulo), fecha o resultado das entregas vencidas.
  // Lote global e só de medição: classifica, não envia nada. Falha aqui nunca derruba o tick.
  let deliveryOutcomes: unknown = null;
  if (!selfMode && !dryRun && isAdmin && (body?.close_outcomes === true || new Date().getUTCHours() === 7)) {
    try {
      if (await isEnabled("delivery_outcomes_v1")) deliveryOutcomes = await closeDeliveryOutcomes(sb);
    } catch (error) {
      deliveryOutcomes = { error: stageError("delivery_outcomes", error) };
    }
  }

  const durationMs = Date.now() - startedAt;

  // Rotação justa: registra a rodada para a próxima seleção priorizar quem
  // ficou mais tempo sem varredura.
  if (!selfMode && !dryRun && userIds.length > 0) {
    try {
      await markProactiveScan(sb, userIds);
    } catch (_error) { /* telemetria de rotação não deve derrubar o tick */ }
  }

  // Telemetria só para execuções do motor (não para o botão do usuário final).
  if (!selfMode && !dryRun && isAdmin) {
    const allErrors = results.flatMap((r) => r.errors.map((e) => ({ user_id: r.user_id, error: e })));
    await sb.from("agent_settings").update({
      last_tick_at: new Date().toISOString(),
      last_tick_duration_ms: durationMs,
      last_tick_users: userIds.length,
      last_tick_errors: allErrors.slice(0, 50),
      next_tick_at: new Date(Date.now() + 3600_000).toISOString(),
    }).eq("id", 1);
  }

  return h.ok({
    ok: true,
    scanned: userIds.length,
    channels: effectiveChannels,
    dry_run: dryRun,
    stages,
    duration_ms: durationMs,
    delivery_outcomes: deliveryOutcomes,
    results,
  });
});