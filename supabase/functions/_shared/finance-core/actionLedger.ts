// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Registro do que o Nino fez (`agent_actions.v1`) — função pura.
//
// Toda confirmação executada vira uma linha em `agent_actions`, com o tipo de ação do catálogo de autonomia, a
// referência da entidade criada/alterada e a janela de desfazer. O registro nunca bloqueia a operação: quem grava é
// best effort, e a idempotência vem da própria confirmação (`idempotency_key = confirmation:<id>`).

import { catalogEntry, UNDO_WINDOW_HOURS, type AutonomyLevel, type AutonomyOrigin } from "./autonomyCatalog.ts";

export const ACTION_LEDGER_VERSION = "agent_actions.v1";

/** Tipo da confirmação (`pending_confirmations.kind`) → tipo de ação do catálogo. */
const KIND_MAP: Record<string, string> = {
  transaction: "transaction.create",
  bulk_transactions: "transaction.create",
  transaction_update: "transaction.update",
  transaction_delete: "transaction.delete",
  transaction_recategorize: "transaction.recategorize",
  goal: "goal.create",
  goal_create: "goal.create",
  goal_update: "goal.update",
  goal_delete: "goal.delete",
  goal_contribution: "goal.contribute",
  transfer: "transfer.create",
  debt: "debt.create",
  debt_payment: "debt.pay",
  card_bill_payment: "card_bill.pay",
  category_create: "category.create",
  category_update: "category.update",
  category_delete: "category.delete",
  shared_expense: "split.create",
  split_receive: "split.receive",
  split_update: "split.update",
  split_delete: "split.delete",
  recurring_create: "recurring.create",
  recurring_update: "recurring.update",
  recurring_delete: "recurring.delete",
  spending_goal_plan: "spending_goal.plan",
  reminder: "reminder.create",
  investment_contribution: "investment.contribute",
};

export function actionKindFromConfirmation(kind: string): string {
  return KIND_MAP[kind] ?? `confirmation.${kind || "unknown"}`;
}

const ID_KEYS = [
  "transaction_id", "goal_id", "debt_id", "category_id", "shared_expense_id", "recurring_id", "transfer_group_id",
  "purchase_group_id", "plan_id", "reminder_id", "id",
] as const;

/** Referência da entidade tocada, a partir do resultado do executor (primeiro id conhecido). */
export function entityRefFrom(result: unknown): { table_hint: string; id: string } | null {
  if (!result || typeof result !== "object") return null;
  const src = result as Record<string, unknown>;
  for (const key of ID_KEYS) {
    const value = src[key];
    if (typeof value === "string" && value.length >= 8) return { table_hint: key === "id" ? "unknown" : key.replace(/_id$/, ""), id: value };
  }
  return null;
}

export type AgentActionRecord = {
  user_id: string;
  action_kind: string;
  origin: AutonomyOrigin;
  level: AutonomyLevel;
  status: "executed";
  summary: string | null;
  payload: Record<string, unknown>;
  result_snapshot: Record<string, unknown> | null;
  entity_ref: { table_hint: string; id: string } | null;
  idempotency_key: string;
  pending_confirmation_id: string | null;
  /** De onde veio a ação: o aviso que a propôs (`{ suggestion_id, channel }`), quando houver. */
  evidence_ref: Record<string, unknown> | null;
  undo_until: string | null;
  executed_at: string;
};

/** Monta a linha de uma confirmação executada (nível A1: a pessoa disse "sim"). */
export function buildConfirmedActionRecord(args: {
  user_id: string;
  confirmation_id: string;
  confirmation_kind: string;
  payload: unknown;
  result: unknown;
  summary?: string | null;
  origin?: AutonomyOrigin;
  now: Date;
}): AgentActionRecord {
  const action_kind = actionKindFromConfirmation(args.confirmation_kind);
  const entry = catalogEntry(action_kind);
  const reversible = entry.undo !== null && !entry.money_movement;
  const asObject = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null);
  const proposedFrom = asObject(asObject(args.payload)?.evidence_ref);
  return {
    user_id: args.user_id,
    action_kind,
    origin: args.origin ?? (proposedFrom ? "proactive" : "user_request"),
    level: "A1",
    status: "executed",
    summary: args.summary ? String(args.summary).slice(0, 280) : null,
    payload: asObject(args.payload) ?? {},
    result_snapshot: asObject(args.result),
    entity_ref: entityRefFrom(args.result),
    idempotency_key: `confirmation:${args.confirmation_id}`,
    pending_confirmation_id: args.confirmation_id,
    evidence_ref: proposedFrom,
    undo_until: reversible ? new Date(args.now.getTime() + UNDO_WINDOW_HOURS * 3_600_000).toISOString() : null,
    executed_at: args.now.toISOString(),
  };
}

/** Confirmação que desfaz outra (`undo_source_confirmation_id` no payload do rascunho de desfazer). */
export function undoSourceOf(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const id = (payload as Record<string, unknown>).undo_source_confirmation_id;
  return typeof id === "string" && id ? id : null;
}
