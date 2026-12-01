// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Resultado de uma entrega proativa (`delivery_outcome.v1`) — função pura.
//
// Hoje só o WhatsApp tem um indício ("respondeu em até 2 h") e o app não registra nada: 0 de 139 notificações lidas em
// 30 dias (01/12/2026). Sem resultado por entrega, nenhuma melhoria de proatividade é verificável. Esta regra fecha cada
// entrega em UM resultado, depois do prazo, e o aprendizado de prioridade passa a ler daqui.
//
// Precedência (o mais forte vence): desfez > agiu > dispensou > interagiu > ignorou (passou o prazo) > pendente.

export const DELIVERY_OUTCOME_VERSION = "delivery_outcome.v1";

export type DeliveryOutcome = "undone" | "acted" | "dismissed" | "engaged" | "ignored";
export const DELIVERY_OUTCOMES: readonly DeliveryOutcome[] = ["undone", "acted", "dismissed", "engaged", "ignored"];

/** Prazo padrão para fechar uma entrega sem reação como "ignorou". */
export const OUTCOME_DEADLINE_HOURS = 48;

export type DeliveryOutcomeInput = {
  channel: string;
  status: string | null;
  delivered_at: string | null;
  acted_at: string | null;
  interacted_at: string | null;
  action_taken?: string | null;
  user_feedback?: string | null;
  false_positive?: boolean | null;
  /** `evidence.feedback.action` gravado pelo app (`open` | `click` | `dismiss`). */
  app_feedback_action?: string | null;
  /** Ação do registro (`agent_actions`) ligada a esta entrega, se houver. */
  linked_action_status?: "executed" | "undone" | string | null;
};

const NEGATIVE_FEEDBACK = new Set(["not_useful", "muted", "dismissed", "dismiss", "wrong", "irrelevant"]);

/**
 * Fecha a entrega. Devolve null enquanto ainda pode mudar (dentro do prazo e sem sinal forte).
 * `at` é o momento do sinal que decidiu (ou o fim do prazo, para "ignorou").
 */
export function classifyDeliveryOutcome(row: DeliveryOutcomeInput, now: Date, deadlineHours = OUTCOME_DEADLINE_HOURS): { outcome: DeliveryOutcome; at: string } | null {
  if (!row.delivered_at) return null;
  const delivered = Date.parse(row.delivered_at);
  if (!Number.isFinite(delivered)) return null;
  const deadline = delivered + deadlineHours * 3_600_000;
  const closed = now.getTime() >= deadline;
  const at = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? value : new Date(Math.min(now.getTime(), deadline)).toISOString();

  if (row.linked_action_status === "undone") return { outcome: "undone", at: at(row.acted_at) };
  if (row.linked_action_status === "executed") return { outcome: "acted", at: at(row.acted_at) };

  const appAction = String(row.app_feedback_action ?? "");
  const feedback = String(row.user_feedback ?? "");
  if (row.false_positive === true || NEGATIVE_FEEDBACK.has(feedback) || appAction === "dismiss" || row.status === "dismissed") {
    return { outcome: "dismissed", at: at(row.acted_at ?? row.interacted_at) };
  }
  // No app, "open" só abriu (interagiu); "click" seguiu o atalho (agiu). O RPC do app marca os dois como `acted`.
  if (appAction === "open") return closed ? { outcome: "engaged", at: at(row.acted_at) } : null;
  if (row.acted_at || appAction === "click") return { outcome: "acted", at: at(row.acted_at) };
  if (!closed) return null;
  if (row.interacted_at) return { outcome: "engaged", at: at(row.interacted_at) };
  return { outcome: "ignored", at: at(null) };
}

/**
 * Tradução para o aprendizado de prioridade (`nino_priority_learning.v1`): agir sobe o tipo; desfazer/dispensar conta
 * como dispensa; ignorar conta como "visto sem agir" (penalidade suave depois de 5); interagir é neutro.
 */
export function outcomeToPriorityEvent(outcome: DeliveryOutcome): "acted" | "dismissed" | "impression" | null {
  if (outcome === "acted") return "acted";
  if (outcome === "undone" || outcome === "dismissed") return "dismissed";
  if (outcome === "ignored") return "impression";
  return null;
}
