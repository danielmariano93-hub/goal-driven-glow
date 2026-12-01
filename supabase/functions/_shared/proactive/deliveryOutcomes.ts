// delivery_outcome.v1 — fecha o resultado das entregas vencidas (lote diário) e alimenta o aprendizado.
// Escrita em lote: no máximo 5 UPDATEs por rodada (um por resultado), sem cron por minuto (E/S de disco).
// deno-lint-ignore-file no-explicit-any
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  classifyDeliveryOutcome, outcomeToPriorityEvent, OUTCOME_DEADLINE_HOURS, type DeliveryOutcome,
} from "../finance-core/deliveryOutcome.ts";

const LOOKBACK_DAYS = 30;
const BATCH = 1000;

export type CloseOutcomesReport = { scanned: number; closed: Record<DeliveryOutcome, number>; errors: string[] };

export async function closeDeliveryOutcomes(sb: SupabaseClient, now = new Date()): Promise<CloseOutcomesReport> {
  const report: CloseOutcomesReport = { scanned: 0, closed: { undone: 0, acted: 0, dismissed: 0, engaged: 0, ignored: 0 }, errors: [] };
  const until = new Date(now.getTime() - OUTCOME_DEADLINE_HOURS * 3_600_000).toISOString();
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000).toISOString();
  const { data, error } = await sb.from("communication_deliveries")
    .select("id,suggestion_id,channel,status,delivered_at,acted_at,interacted_at,action_taken,user_feedback,false_positive,evidence")
    .is("outcome", null)
    .not("delivered_at", "is", null)
    .gte("delivered_at", since)
    .lte("delivered_at", until)
    .order("delivered_at", { ascending: true })
    .limit(BATCH);
  if (error) return { ...report, errors: [`load:${error.message}`] };
  const rows = (data as any[]) ?? [];
  report.scanned = rows.length;
  if (!rows.length) return report;

  // Ação do registro ligada à entrega (A2: a confirmação nasce do aviso e guarda `{ suggestion_id, channel }`).
  // Uma ação desfeita vence uma executada para a mesma entrega.
  const linked = new Map<string, string>();
  const keep = (key: string, status: string) => {
    if (status === "undone" || !linked.has(key)) linked.set(key, status);
  };
  const suggestionIds = [...new Set(rows.map((r) => r.suggestion_id).filter(Boolean).map(String))];
  for (let i = 0; i < suggestionIds.length; i += 200) {
    const { data: actions } = await sb.from("agent_actions")
      .select("status,evidence_ref")
      .in("evidence_ref->>suggestion_id", suggestionIds.slice(i, i + 200));
    for (const action of (actions as any[]) ?? []) {
      const ref = action?.evidence_ref ?? {};
      if (ref.suggestion_id) keep(`${ref.suggestion_id}:${ref.channel ?? "whatsapp"}`, String(action.status));
    }
  }
  const linkOf = (row: any) => linked.get(`${row.suggestion_id}:${row.channel}`) ?? null;

  const groups = new Map<DeliveryOutcome, string[]>();
  for (const row of rows) {
    const verdict = classifyDeliveryOutcome({
      channel: row.channel, status: row.status, delivered_at: row.delivered_at, acted_at: row.acted_at,
      interacted_at: row.interacted_at, action_taken: row.action_taken, user_feedback: row.user_feedback,
      false_positive: row.false_positive, app_feedback_action: row.evidence?.feedback?.action ?? null,
      linked_action_status: linkOf(row),
    }, now);
    if (!verdict) continue;
    const list = groups.get(verdict.outcome) ?? [];
    list.push(String(row.id));
    groups.set(verdict.outcome, list);
  }
  const at = now.toISOString();
  for (const [outcome, list] of groups) {
    const { error: updateError } = await sb.from("communication_deliveries")
      .update({ outcome, outcome_at: at } as any)
      .in("id", list)
      .is("outcome", null);
    if (updateError) report.errors.push(`${outcome}:${updateError.message}`);
    else report.closed[outcome] = list.length;
  }
  return report;
}

/** Resultados das entregas da pessoa como eventos do aprendizado de prioridade. */
export async function loadDeliveryOutcomeEvents(sb: SupabaseClient, userId: string, days = 45) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data } = await sb.from("communication_deliveries")
    .select("id,kind,outcome,outcome_at")
    .eq("user_id", userId)
    .not("outcome", "is", null)
    .gte("outcome_at", since)
    .limit(1000);
  const events: Array<{ kind: string; fingerprint: string; event: string; created_at: string }> = [];
  for (const row of (data as any[]) ?? []) {
    const event = outcomeToPriorityEvent(row.outcome as DeliveryOutcome);
    if (!event || !row.kind) continue;
    events.push({ kind: String(row.kind), fingerprint: `delivery:${row.id}`, event, created_at: String(row.outcome_at) });
  }
  return events;
}
