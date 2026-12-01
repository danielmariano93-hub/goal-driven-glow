// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Pirâmide de comunicação (`comm_pyramid.v1`) — função pura.
//
// Decisão de 01/12/2026: o limite diário vale para INTERRUPÇÕES de menor prioridade; o que é prioritário sai mesmo com
// o limite atingido.
//   P0 obrigatório      → sempre sai (risco de caixa/dívida em até 3 dias, atraso, cobrança suspeita, recibo de ação
//                          que o Nino executou sozinho, resposta a pedido da pessoa).
//   P1 importante       → proteção com prazo (fatura, conta, compromisso): cota própria por dia.
//   P2 orientação       → antecipar, metas, organização: limite diário comum + cotas dos pilares.
//   P3 hábito/rotina    → check-in, resumo, lembrete de hábito: só com sobra e nunca no dia de um P0/P1.

export const COMM_PYRAMID_VERSION = "comm_pyramid.v1";

export type PyramidLevel = "P0" | "P1" | "P2" | "P3";

export const P1_DAILY_CAP = 2;
/** Limite do dia para P2 + P3 juntos (o P0 não conta; o P1 tem a cota dele). */
export const SHARED_DAILY_CAP = 3;

/** Kinds que sempre são P0, independentemente de prazo. */
const ALWAYS_P0 = new Set(["debt_overdue", "duplicate_expense", "duplicate_charge", "suspicious_charge", "action_receipt", "action_undo_reminder"]);
const PROTECT = new Set([
  "bill_due_reminder", "card_bill_pressure", "card_closing_soon", "debt_due_soon", "debt_installment_due",
  "debt_overdue", "forgotten_bill", "cash_flow_imbalance", "upcoming_cash_pressure",
  "recurring_commitment_pressure", "expected_recurring_payment",
]);
const ROUTINE = new Set([
  "emotional_checkin_due", "emotional_checkin_event", "emotional_checkin_weekly", "hb_cue_reminder", "hb_daily_recap", "hb_automaticity_due",
  "hb_streak_milestone", "hb_weekly_review", "mid_month_checkin",
]);

export type PyramidInput = {
  kind: string;
  severity?: "critical" | "attention" | "info" | string | null;
  days_until?: number | null;
};

export function pyramidLevel(item: PyramidInput): PyramidLevel {
  if (ALWAYS_P0.has(item.kind)) return "P0";
  if (PROTECT.has(item.kind)) {
    if (item.severity === "critical") return "P0";
    if (item.days_until != null && item.days_until <= 3) return "P0";
    return "P1";
  }
  if (ROUTINE.has(item.kind)) return "P3";
  return "P2";
}

export type PyramidUsage = { P0: number; P1: number; P2: number; P3: number };
export const emptyPyramidUsage = (): PyramidUsage => ({ P0: 0, P1: 0, P2: 0, P3: 0 });

/** Motivo para segurar a mensagem; null = pode sair. `usage` já inclui o que saiu hoje e nesta rodada. */
export function pyramidGate(level: PyramidLevel, usage: PyramidUsage): string | null {
  if (level === "P0") return null;
  if (level === "P1") return usage.P1 >= P1_DAILY_CAP ? "p1_daily_cap" : null;
  if (usage.P2 + usage.P3 >= SHARED_DAILY_CAP) return "shared_daily_cap";
  if (level === "P3" && (usage.P0 > 0 || usage.P1 > 0)) return "p3_yields_to_priority_day";
  return null;
}

/** Ordem de envio: nível primeiro, depois a pontuação original (estável). */
export function orderByPyramid<T extends PyramidInput>(items: T[]): T[] {
  const rank = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
  return items.map((item, index) => ({ item, index, r: rank[pyramidLevel(item)] }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.item);
}
