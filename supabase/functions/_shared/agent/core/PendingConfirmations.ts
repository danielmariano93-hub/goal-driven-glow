// Lookup helper for the single pending confirmation per (conversation,user).
// deno-lint-ignore-file no-explicit-any
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { resolveDebtPaymentAccount } from "./DebtPaymentAccount.ts";
import { verifyPersisted, type PersistenceProof } from "./PersistenceProof.ts";

export type PendingRow = {
  id: string;
  kind: string;
  payload: unknown;
  summary_text: string;
  status: string;
  expires_at: string;
  user_id: string;
  conversation_id: string;
  created_at?: string | null;
};

const RECURRING_KINDS = new Set(["recurring_create", "recurring_update", "recurring_delete"]);
const LIFECYCLE_KINDS = new Set([
  "debt_payment",
  "goal_update", "goal_delete",
  "category_create", "category_update", "category_delete",
  "split_update", "split_delete",
]);

/** Canonical executor selection used by text confirmation, app buttons and
 * tool-driven confirmation. */
export function confirmationExecutor(kind: string): string {
  if (kind === "shared_expense") return "agent_execute_shared_expense_confirmation";
  if (kind === "transaction") return "agent_execute_transaction_confirmation_v2";
  if (kind === "goal_create") return "agent_execute_goal_create_confirmation_v1";
  if (kind === "investment_contribution") return "agent_execute_investment_contribution_v1";
  if (kind === "spending_goal_plan") return "agent_execute_spending_goal_plan_confirmation_v1";
  if (kind === "split_receive") return "agent_execute_split_receive_confirmation_v1";
  if (RECURRING_KINDS.has(kind)) return "agent_execute_recurring_confirmation_v1";
  if (LIFECYCLE_KINDS.has(kind)) return "agent_execute_lifecycle_confirmation_v1";
  return "agent_execute_confirmation";
}

export async function findPending(
  sb: SupabaseClient,
  conversation_id: string,
  user_id: string,
): Promise<PendingRow | null> {
  const { data } = await sb.from("pending_confirmations")
    .select("id, kind, payload, summary_text, status, expires_at, user_id, conversation_id, created_at")
    .eq("conversation_id", conversation_id)
    .eq("user_id", user_id)
    .eq("status", "pending")
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  return (data as PendingRow | null) ?? null;
}

export async function findLatestPendingOrExpired(
  sb: SupabaseClient,
  conversation_id: string,
  user_id: string,
): Promise<PendingRow | null> {
  const { data } = await sb.from("pending_confirmations")
    .select("id, kind, payload, summary_text, status, expires_at, user_id, conversation_id, created_at")
    .eq("conversation_id", conversation_id)
    .eq("user_id", user_id)
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as PendingRow | null) ?? null;
}

export type ConfirmationExecution = {
  ok: boolean;
  error: string | null;
  idempotent: boolean;
  result: any;
  proof: PersistenceProof;
};

export async function executeConfirmation(
  sb: SupabaseClient,
  pending: Pick<PendingRow, "id" | "kind" | "user_id">,
  opts: { source_message_id?: string | null } = {},
): Promise<ConfirmationExecution> {
  const empty: PersistenceProof = { proven: false, reason: "not_executed", table: null, id: null };
  // Pagamento de dívida sem conta (rascunho antigo, lembrete de parcela): o banco recusaria com
  // "account_id required". A conta é escolhida pela mesma regra do rascunho; se houver mais de
  // uma possível, nada é gravado e a pessoa diz de qual conta saiu.
  if (pending.kind === "debt_payment") {
    const ensured = await ensureDebtPaymentAccount(sb, pending);
    if (!ensured.ok) return { ok: false, error: ensured.error, idempotent: false, result: ensured.result, proof: empty };
  }
  const { data, error } = await sb.rpc(confirmationExecutor(pending.kind), {
    p_confirmation_id: pending.id,
    p_source_message_id: opts.source_message_id ?? null,
  });
  if (error) return { ok: false, error: `confirmation_rpc_failed:${error.message}`, idempotent: false, result: null, proof: empty };
  const res = (data ?? null) as { ok?: boolean; result?: any; error?: string; idempotent?: boolean } | null;
  if (!res?.ok) return { ok: false, error: res?.error ?? "confirmation_failed", idempotent: false, result: res?.result ?? null, proof: empty };
  const idempotent = !!res.idempotent;
  const proof = await verifyPersisted(sb, {
    kind: pending.kind, user_id: pending.user_id, result: res.result, idempotent,
  });
  return { ok: true, error: null, idempotent, result: res.result ?? null, proof };
}

async function ensureDebtPaymentAccount(
  sb: SupabaseClient,
  pending: Pick<PendingRow, "id" | "kind" | "user_id">,
): Promise<{ ok: true } | { ok: false; error: string; result: unknown }> {
  const { data: row } = await sb.from("pending_confirmations")
    .select("payload,status").eq("id", pending.id).eq("user_id", pending.user_id).maybeSingle();
  const payload = ((row as any)?.payload ?? null) as Record<string, unknown> | null;
  if (!payload || (row as any)?.status !== "pending" || payload.account_id) return { ok: true };
  const resolved = await resolveDebtPaymentAccount(sb, {
    user_id: pending.user_id, debt_id: payload.debt_id ? String(payload.debt_id) : null,
  });
  if (resolved.kind !== "one") {
    const accounts = resolved.kind === "many" ? resolved.accounts : [];
    return { ok: false, error: resolved.kind === "many" ? "account_ambiguous" : "account_not_found", result: { accounts } };
  }
  const { error } = await sb.from("pending_confirmations")
    .update({ payload: { ...payload, account_id: resolved.account.id } })
    .eq("id", pending.id).eq("status", "pending");
  if (error) return { ok: false, error: `confirmation_account_bind_failed:${error.message}`, result: null };
  return { ok: true };
}
