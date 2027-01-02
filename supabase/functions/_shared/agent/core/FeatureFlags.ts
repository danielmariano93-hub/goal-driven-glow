// FeatureFlags — leitura server-side dos flags globais do agente em
// `public.agent_runtime_flags`. Cache curto em memória (60s) para evitar hit por
// turno. Fail-open com defaults.
//
// Antes este módulo lia `financial_feature_flags` (tabela por usuário, com uma
// coluna booleana por recurso) procurando colunas `flag_name/enabled` que nunca
// existiram: toda leitura caía silenciosamente no default e nenhum flag era
// realmente consultável em produção. `agent_runtime_flags` é a tabela chave/valor
// que o runtime consulta de fato (`nino_efficiency.v2`).
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const env = (name: string): string =>
  ((globalThis as any).Deno?.env?.get(name) ?? "") as string;

export type FlagName =
  | "artifacts_v2_strict"
  | "commit_movement_rpc"
  | "channel_guard"
  | "shared_goals"
  | "split_v2"
  | "outbound_dlq"
  | "evidence_pack_v1"
  | "deterministic_first_v2"
  | "progressive_tools_v1"
  | "context_budget_v2"
  | "model_routing_v2"
  | "document_efficiency_v1"
  | "composite_analysis_v1"
  | "semantic_ir_v3"
  | "semantic_ir_multiquery_v1"
  | "semantic_completeness_v1"
  | "semantic_allowed_claims_v1"
  | "semantic_topic_state_v1"
  | "semantic_investigation_loop_v1"
  | "semantic_capability_rescue_v1"
  | "narrative_layer_v1"
  | "adaptive_execution_v1"
  | "conversation_threads_v1"
  | "semantic_topic_retrieval_v1"
  | "semantic_ir_v4"
  | "semantic_preservation_v1"
  | "typical_monthly_v1"
  | "write_workflow_v1"
  | "conversation_brain_v1"
  | "runtime_v3_authority_v1"
  | "conversational_composer_v1"
  | "relationship_memory_v1"
  | "compound_turns_v1"
  | "advisor_reasoning_v1"
  | "v3_first_authority_v1"
  | "generic_aggregate_v1"
  | "comm_pillars_v1"
  | "critical_day_plan_v1"
  | "comm_pyramid_v1"
  | "emotional_checkin_event_v1"
  | "autonomy_v1"
  | "delivery_outcomes_v1"
  | "proactive_actions_v1"
  | "proactive_events_v1"
  | "home_feed_dedupe_v1"
  | "memory_v2"
  | "investment_contribution_v1"
  // nino_goal_reference.v1 — referência única de meta (oferta guarda a meta; próximo passo confere a meta citada).
  | "goal_reference_v1"
  | "conversation_state_v1"
  | "conversation_state_shadow_v1"
  // nino_interpreter_prompt_lean.v1 — instrução do interpretador enxuta (piloto: usuários sintéticos).
  | "interpreter_prompt_lean_v1"
  // nino_requested_period_gate.v1 — período pedido que nenhuma ferramenta leu vira falha honesta (sem a chave: só rastreio).
  | "period_fulfillment_gate_v1"
  // conversation_turn_lock.v1 — um turno por conversa no WhatsApp (mensagens da mesma pessoa em fila).
  | "conversation_turn_lock_v1";

const DEFAULTS: Record<FlagName, boolean> = {
  artifacts_v2_strict: false,
  commit_movement_rpc: false,
  channel_guard: true,
  shared_goals: false,
  split_v2: true,
  outbound_dlq: true,
  evidence_pack_v1: true,
  deterministic_first_v2: true,
  progressive_tools_v1: true,
  context_budget_v2: true,
  model_routing_v2: true,
  document_efficiency_v1: true,
  composite_analysis_v1: true,
  semantic_ir_v3: false,
  semantic_ir_multiquery_v1: false,
  semantic_completeness_v1: false,
  semantic_allowed_claims_v1: false,
  semantic_topic_state_v1: false,
  semantic_investigation_loop_v1: false,
  semantic_capability_rescue_v1: false,
  narrative_layer_v1: false,
  adaptive_execution_v1: false,
  conversation_threads_v1: false,
  semantic_topic_retrieval_v1: false,
  semantic_ir_v4: false,
  semantic_preservation_v1: false,
  typical_monthly_v1: false,
  write_workflow_v1: false,
  conversation_brain_v1: false,
  runtime_v3_authority_v1: false,
  conversational_composer_v1: false,
  relationship_memory_v1: false,
  compound_turns_v1: false,
  advisor_reasoning_v1: false,
  v3_first_authority_v1: false,
  generic_aggregate_v1: false,
  // nino_comm_pillars.v1 — pilares de comunicação (teto diário, cotas por pilar, fim da vaga fantasma). Por usuário.
  comm_pillars_v1: false,
  // nino_day_plan_offer.v1 — plano do dia crítico (qualquer dia da semana) com convite por estado da meta e fechamento no dia seguinte.
  critical_day_plan_v1: false,
  // comm_pyramid.v1 — pirâmide P0..P3 sobre os pilares (P0 sempre sai; P3 só com sobra). Por usuário.
  comm_pyramid_v1: false,
  // Check-in emocional por acontecimento (compra fora do padrão) + reflexão semanal, no lugar do lembrete diário.
  emotional_checkin_event_v1: false,
  // autonomy_contract.v1 — ações A2 (executar com desfazer). Sem a flag, nada passa de A1.
  autonomy_v1: false,
  delivery_outcomes_v1: false,
  proactive_actions_v1: false,
  proactive_events_v1: false,
  home_feed_dedupe_v1: false,
  memory_v2: false,
  investment_contribution_v1: false,
  goal_reference_v1: false,
  conversation_state_v1: false,
  conversation_state_shadow_v1: false,
  interpreter_prompt_lean_v1: false,
  period_fulfillment_gate_v1: false,
  // Ligado por padrão: desligar = agent_runtime_flags(conversation_turn_lock_v1, enabled=false).
  conversation_turn_lock_v1: true,
};

const ROLLOUT_FLAGS = new Set<FlagName>([
  "semantic_ir_v3",
  "semantic_ir_multiquery_v1",
  "semantic_completeness_v1",
  "semantic_allowed_claims_v1",
  "semantic_topic_state_v1",
  "semantic_investigation_loop_v1",
  "narrative_layer_v1",
  "semantic_capability_rescue_v1",
  "adaptive_execution_v1",
  "conversation_threads_v1",
  "semantic_topic_retrieval_v1",
  "conversation_brain_v1",
  "runtime_v3_authority_v1",
  "conversational_composer_v1",
  "relationship_memory_v1",
  "compound_turns_v1",
  "advisor_reasoning_v1",
  "v3_first_authority_v1",
  "generic_aggregate_v1",
  "comm_pillars_v1",
  "critical_day_plan_v1",
  "comm_pyramid_v1",
  "emotional_checkin_event_v1",
  "autonomy_v1",
  "delivery_outcomes_v1",
  "proactive_actions_v1",
  "proactive_events_v1",
  "home_feed_dedupe_v1",
  "memory_v2",
  "investment_contribution_v1",
  "goal_reference_v1",
  "conversation_state_v1",
  "conversation_state_shadow_v1",
  "interpreter_prompt_lean_v1",
  "period_fulfillment_gate_v1",
]);

let cache: { at: number; map: Record<string, boolean> } | null = null;
const TTL_MS = 60_000;

async function load(): Promise<Record<string, boolean>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.map;
  try {
    const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data } = await sb.from("agent_runtime_flags").select("flag_name,enabled");
    const map: Record<string, boolean> = {};
    for (const row of (data ?? []) as Array<{ flag_name: string; enabled: boolean }>) {
      map[row.flag_name] = Boolean(row.enabled);
    }
    cache = { at: Date.now(), map };
    return map;
  } catch (_e) {
    return {};
  }
}

type RolloutConfig = {
  enabled: boolean;
  rollout_percent: number;
  pilot_user_ids: string[];
};

let rolloutCache: { at: number; map: Record<string, RolloutConfig> } | null = null;

function stableBucket(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

export function rolloutDecision(
  flagName: string,
  userId: string,
  cfg: RolloutConfig,
): boolean {
  if (!cfg.enabled) return false;
  if (cfg.pilot_user_ids.includes(userId)) return true;
  const pct = Math.max(0, Math.min(100, Number(cfg.rollout_percent ?? 0)));
  if (pct <= 0) return false;
  if (pct >= 100) return true;
  return stableBucket(`${flagName}:${userId}`) < pct;
}

async function loadRollouts(): Promise<Record<string, RolloutConfig>> {
  if (rolloutCache && Date.now() - rolloutCache.at < TTL_MS) return rolloutCache.map;
  try {
    const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await sb.from("agent_runtime_flags")
      .select("flag_name,enabled,rollout_percent,pilot_user_ids");
    if (error) throw error;
    const map: Record<string, RolloutConfig> = {};
    for (const row of (data ?? []) as Array<{
      flag_name: string; enabled: boolean; rollout_percent?: number | null; pilot_user_ids?: string[] | null;
    }>) {
      map[row.flag_name] = {
        enabled: Boolean(row.enabled),
        rollout_percent: Number(row.rollout_percent ?? 100),
        pilot_user_ids: Array.isArray(row.pilot_user_ids) ? row.pilot_user_ids.map(String) : [],
      };
    }
    rolloutCache = { at: Date.now(), map };
    return map;
  } catch {
    return {};
  }
}

export async function isEnabled(name: FlagName, userId?: string): Promise<boolean> {
  const map = await load();
  const enabled = name in map ? map[name] : (DEFAULTS[name] ?? false);
  if (!enabled || !userId || !ROLLOUT_FLAGS.has(name)) return enabled;

  const rollout = (await loadRollouts())[name];
  if (!rollout) return false;
  return rolloutDecision(name, userId, rollout);
}

export async function flagSnapshot<T extends FlagName>(names: readonly T[]): Promise<Record<T, boolean>> {
  const map = await load();
  const out = {} as Record<T, boolean>;
  for (const name of names) out[name] = name in map ? map[name] : (DEFAULTS[name] ?? false);
  return out;
}

export function resetFlagCacheForTests() {
  cache = null;
  rolloutCache = null;
}
